import { Router } from 'express';
import Player from '../models/Player.js';
import AuctionSession from '../models/AuctionSession.js';
import { authMiddleware, adminOnly } from '../lib/auth.js';

const router = Router();

const VALID_FOOTBALL_SKILLS = ['Forward', 'Midfielder', 'Defender', 'Goalkeeper'];
const CRICKET_TO_FOOTBALL_MAP = {
  'batsman': 'Forward',
  'bowler': 'Midfielder',
  'all-rounder': 'Defender',
  'allrounder': 'Defender',
  'wicketkeeper': 'Goalkeeper',
  'wicket-keeper': 'Goalkeeper',
  'fielder': 'Defender',
};

function normalizeFootballSkills(skills = []) {
  const normalized = [];
  for (const s of skills) {
    if (VALID_FOOTBALL_SKILLS.includes(s)) {
      normalized.push(s);
    } else {
      const mapped = CRICKET_TO_FOOTBALL_MAP[s.toLowerCase().trim()];
      normalized.push(mapped || 'Forward');
    }
  }
  const unique = Array.from(new Set(normalized));
  return unique.length ? unique : ['Forward'];
}

function getSportFilter(req) {
  const sport = req.query.sport || req.body?.sport || 'cricket';
  return sport === 'football'
    ? { sport: 'football' }
    : { $or: [{ sport: 'cricket' }, { sport: { $exists: false } }] };
}

// GET /api/players/public — no auth required, shows all players with basic info
router.get('/public', async (req, res) => {
  try {
    const sportFilter = getSportFilter(req);
    const players = await Player.find(sportFilter)
      .populate('soldTo', 'name')
      .populate({ path: 'captainId', select: 'name teamId', populate: { path: 'teamId', select: 'name' } })
      .select('name photo skills basePrice status soldTo soldPrice sport isCaptain captainId isMysteryPlayer mysteryConfig')
      .sort({ name: 1 });

    const masked = players.map(pl => {
      const p = pl.toObject();
      if (!p.isMysteryPlayer || p.status === 'sold') {
        delete p.mysteryConfig;
        delete p.revealedTo;
        return p;
      }
      const blurredPhoto = p.mysteryConfig?.blurredPhoto || '';
      const roleHint = p.mysteryConfig?.roleHint;
      delete p.mysteryConfig;
      delete p.revealedTo;
      return {
        ...p,
        name: '???',
        photo: blurredPhoto,
        skills: roleHint ? [roleHint] : [],
        _isMasked: true,
      };
    });

    res.json({ players: masked });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/players
router.get('/', authMiddleware, async (req, res) => {
  try {
    const { page = 1, pageSize = 10, status } = req.query;
    const p = Math.max(1, parseInt(page));
    const ps = Math.min(500, parseInt(pageSize));
    const sportFilter = getSportFilter(req);

    let query = { ...sportFilter };
    if (req.user.role === 'captain') {
      query.status = { $in: ['available', 'resold'] };
    }
    if (status && status !== 'all') {
      query.status = status;
    }

    const total = await Player.countDocuments(query);
    const players = await Player.find(query)
      .populate('soldTo', 'name')
      .populate({ path: 'captainId', select: 'name email teamId', populate: { path: 'teamId', select: 'name' } })
      .sort({ createdAt: -1 })
      .skip((p - 1) * ps)
      .limit(ps);

    // Auto-normalize football skills if any legacy or mismatched records exist
    const isFootball = req.query.sport === 'football' || req.body?.sport === 'football';

    let result = players.map(pl => {
      const obj = pl.toObject();
      if ((isFootball || obj.sport === 'football') && obj.skills?.length) {
        obj.skills = normalizeFootballSkills(obj.skills);
      }
      return obj;
    });

    if (req.user.role === 'captain') {
      result = result.map(obj => {
        if (!obj.isMysteryPlayer) return obj;
        const soldToId = obj.soldTo?._id ? obj.soldTo._id.toString() : obj.soldTo?.toString();
        const myTeamId = req.user.teamId?.toString();
        if (obj.status === 'sold' && soldToId && myTeamId && soldToId === myTeamId) {
          delete obj.mysteryConfig;
          delete obj.revealedTo;
          return obj;
        }
        const blurredPhoto = obj.mysteryConfig?.blurredPhoto || '';
        const roleHint = obj.mysteryConfig?.roleHint;
        delete obj.mysteryConfig;
        delete obj.revealedTo;
        return {
          ...obj,
          name: '???',
          photo: blurredPhoto,
          skills: roleHint ? [roleHint] : [],
          _isMasked: true,
        };
      });
    }

    res.json({ players: result, total, page: p, pageSize: ps });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/players/:id/reveal — captain consumes 1 reveal token to unmask mystery player
router.post('/:id/reveal', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    let teamId = req.user.teamId || req.body.teamId;
    if (!teamId && req.user.id) {
      const User = (await import('../models/User.js')).default;
      const u = await User.findById(req.user.id);
      teamId = u?.teamId;
    }
    if (!teamId) return res.status(400).json({ error: 'No team assigned to your account' });

    const Team = (await import('../models/Team.js')).default;
    const team = await Team.findById(teamId);
    if (!team) return res.status(404).json({ error: 'Team not found' });

    if (team.isLocked) {
      return res.status(403).json({
        error: `Your account is locked (${team.lockReason || 'Anti-cheat violation'}). Please wait for the admin to unlock you.`
      });
    }

    const player = await Player.findById(id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    if (!player.isMysteryPlayer) return res.status(400).json({ error: 'Player is not a mystery player' });

    const alreadyRevealed = player.revealedTo?.some(tId => tId.toString() === team._id.toString());
    if (alreadyRevealed) {
      return res.json({ player, tokensLeft: team.revealTokens, alreadyRevealed: true });
    }

    if ((team.revealTokens || 0) < 1) {
      return res.status(400).json({ error: 'No reveal tokens remaining' });
    }

    const updatedTeam = await Team.findOneAndUpdate(
      { _id: team._id, revealTokens: { $gt: 0 } },
      { $inc: { revealTokens: -1 } },
      { returnDocument: 'after' }
    );
    if (!updatedTeam) {
      return res.status(400).json({ error: 'No reveal tokens remaining' });
    }

    const updatedPlayer = await Player.findByIdAndUpdate(
      id,
      { $addToSet: { revealedTo: team._id } },
      { returnDocument: 'after' }
    );

    const io = global._io;
    if (io) io.emit('team:token_used', { teamId: team._id.toString(), revealTokens: updatedTeam.revealTokens });

    res.json({
      player: updatedPlayer,
      tokensLeft: updatedTeam.revealTokens,
      success: true,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/players/bulk — bulk insert players (from CSV or multiple selection)
router.post('/bulk', authMiddleware, adminOnly, async (req, res) => {
  try {
    const { players = [], sport = 'cricket' } = req.body;
    if (!Array.isArray(players) || !players.length) {
      return res.status(400).json({ error: 'No players provided' });
    }

    const isFootball = sport === 'football';
    const docs = players.map(p => {
      let skills = p.skills || [];
      if (isFootball || p.sport === 'football') {
        skills = normalizeFootballSkills(skills);
      }
      return {
        name: (p.name || '').trim(),
        gender: p.gender || 'Male',
        basePrice: Number(p.basePrice) || (isFootball ? 50 : 20),
        status: p.status || 'available',
        sport: isFootball ? 'football' : (p.sport || 'cricket'),
        skills,
        photo: p.photo || '',
        isMysteryPlayer: !!p.isMysteryPlayer,
        mysteryConfig: p.mysteryConfig || {},
      };
    }).filter(p => p.name);

    if (!docs.length) {
      return res.status(400).json({ error: 'No valid players found in data' });
    }

    const inserted = await Player.insertMany(docs);

    const io = global._io;
    if (io) {
      io.emit('players:updated', { sport: isFootball ? 'football' : 'cricket' });
    }

    res.status(201).json({
      success: true,
      count: inserted.length,
      players: inserted,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/players
router.post('/', authMiddleware, adminOnly, async (req, res) => {
  try {
    const sport = req.body.sport === 'football' ? 'football' : 'cricket';
    let skills = req.body.skills || [];
    if (sport === 'football') {
      skills = normalizeFootballSkills(skills);
    }
    const player = await Player.create({ ...req.body, skills, sport });
    res.status(201).json({ player });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/players/:id
router.put('/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const existing = await Player.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Player not found' });

    const update = { ...req.body };
    if (update.sport === 'football' && update.skills) {
      update.skills = normalizeFootballSkills(update.skills);
    }
    if (existing.isCaptain) {
      update.status = 'captain';
    }
    const player = await Player.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after' });
    if (existing.isCaptain && update.name) {
      const User = (await import('../models/User.js')).default;
      await User.updateOne({ playerId: player._id, role: 'captain' }, { $set: { name: player.name } });
    }
    res.json({ player });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/players/all — delete all players for given sport
router.delete('/all', authMiddleware, adminOnly, async (req, res) => {
  try {
    const sport = req.query.sport === 'football' ? 'football' : 'cricket';
    const sportFilter = getSportFilter(req);

    // Close all active auction sessions for this sport
    await AuctionSession.updateMany(
      { status: { $in: ['active', 'finalizing'] }, ...sportFilter },
      { status: 'closed', endedAt: new Date() }
    );

    // Remove players and captains from teams of this sport
    const Team = (await import('../models/Team.js')).default;
    const User = (await import('../models/User.js')).default;
    await Team.updateMany(
      sportFilter,
      { $set: { players: [], playerCount: 0, pointsSpent: 0, budget: 1000, captainId: null } }
    );
    await User.deleteMany({ role: 'captain', ...sportFilter });

    // Delete players for this sport only
    await Player.deleteMany(sportFilter);

    const io = global._io;
    if (io) {
      io.emit('players:updated', { sport });
    }
    res.json({ success: true, sport });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/players/:id
router.delete('/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const player = await Player.findById(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    const sport = player.sport || 'cricket';

    // Check if player is currently in an active or finalizing session
    const activeSession = await AuctionSession.findOne({ playerId: req.params.id, status: { $in: ['active', 'finalizing'] } });
    if (activeSession) {
      return res.status(400).json({ error: 'Cannot delete player while they are live in auction' });
    }

    // If player was a captain, unlink team and remove captain user
    if (player.isCaptain && player.captainId) {
      const Team = (await import('../models/Team.js')).default;
      const User = (await import('../models/User.js')).default;
      await Team.updateMany({ captainId: player.captainId }, { $set: { captainId: null } });
      await User.deleteOne({ _id: player.captainId, role: 'captain' });
    }

    // If player was sold to a team, remove from team and refund
    if (player.soldTo && player.soldPrice) {
      const Team = (await import('../models/Team.js')).default;
      await Team.findByIdAndUpdate(player.soldTo, {
        $pull: { players: player._id },
        $inc: { pointsSpent: -player.soldPrice, budget: player.soldPrice, playerCount: -1 },
      });
    }

    await Player.findByIdAndDelete(req.params.id);
    const io = global._io;
    if (io) io.emit('players:updated', { sport });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
