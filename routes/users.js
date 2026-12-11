import { Router } from 'express';
import bcrypt from 'bcryptjs';
import User from '../models/User.js';
import Team from '../models/Team.js';
import Player from '../models/Player.js';
import AuctionSession from '../models/AuctionSession.js';
import { authMiddleware, adminOnly } from '../lib/auth.js';
import { sendCaptainCredentials } from '../lib/mailer.js';

const router = Router();

function getSportFilter(req) {
  const sport = req.query.sport || req.body?.sport || 'cricket';
  return sport === 'football'
    ? { sport: 'football' }
    : { $or: [{ sport: 'cricket' }, { sport: { $exists: false } }, { sport: null }] };
}

// GET /api/users — list captains scoped to sport
router.get('/', authMiddleware, adminOnly, async (req, res) => {
  try {
    const sportFilter = getSportFilter(req);
    const users = await User.find({ role: 'captain', ...sportFilter })
      .select('-passwordHash')
      .populate('teamId', 'name')
      .populate('playerId', 'name photo skills gender status isCaptain')
      .sort({ name: 1 });
    res.json({ users });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/users — admin promotes an existing player to captain for a specific sport
router.post('/', authMiddleware, adminOnly, async (req, res) => {
  try {
    const { playerId, email, password, sport = 'cricket', teamId } = req.body;
    const targetSport = sport === 'football' ? 'football' : 'cricket';
    const normalizedEmail = (email || '').trim().toLowerCase();

    if (!playerId) {
      return res.status(400).json({ error: 'Please select an existing player first' });
    }
    if (!normalizedEmail || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const player = await Player.findById(playerId);
    if (!player) {
      return res.status(404).json({ error: 'Selected player not found' });
    }

    const playerSport = player.sport || 'cricket';
    if (playerSport !== targetSport) {
      return res.status(400).json({ error: `Sport mismatch: player is ${playerSport}, not ${targetSport}` });
    }
    if (player.isCaptain || player.status === 'captain') {
      return res.status(400).json({ error: 'This player is already a captain' });
    }
    if (player.status === 'sold' && player.soldTo) {
      return res.status(400).json({ error: 'This player is already sold to a team. Remove them from the team first.' });
    }

    const activeSession = await AuctionSession.findOne({
      playerId: player._id,
      status: { $in: ['active', 'finalizing'] },
    });
    if (activeSession) {
      return res.status(400).json({ error: 'Cannot make a player captain while they are live in auction' });
    }

    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) return res.status(400).json({ error: 'User with this email already exists' });

    let assignedTeam = null;
    if (teamId) {
      assignedTeam = await Team.findById(teamId);
      if (!assignedTeam) return res.status(404).json({ error: 'Team not found' });
      if (assignedTeam.captainId) {
        return res.status(400).json({ error: 'This team already has a captain assigned' });
      }
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await User.create({
      name: player.name,
      email: normalizedEmail,
      passwordHash,
      role: 'captain',
      sport: targetSport,
      playerId: player._id,
      teamId: assignedTeam ? assignedTeam._id : null,
    });

    await Player.findByIdAndUpdate(player._id, {
      isCaptain: true,
      captainId: user._id,
      status: 'captain',
      soldTo: null,
      soldPrice: null,
    });

    if (assignedTeam) {
      await Team.findByIdAndUpdate(assignedTeam._id, { captainId: user._id });
    }

    // Send credentials to captain's Gmail
    await sendCaptainCredentials({
      name: user.name,
      email: user.email,
      password,
      teamName: assignedTeam?.name || '',
      sport: user.sport,
    });

    const populatedUser = await User.findById(user._id)
      .select('-passwordHash')
      .populate('teamId', 'name')
      .populate('playerId', 'name photo skills gender status isCaptain');

    res.status(201).json({
      user: populatedUser,
      emailSent: true,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/users/:id/send-credentials — re-send credentials to captain's Gmail
router.post('/:id/send-credentials', authMiddleware, adminOnly, async (req, res) => {
  try {
    const { password } = req.body;
    const user = await User.findById(req.params.id).populate('teamId');
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!password) return res.status(400).json({ error: 'Password required to send credentials' });

    await sendCaptainCredentials({
      name: user.name,
      email: user.email,
      password,
      teamName: user.teamId?.name || '',
      sport: user.sport || 'cricket',
    });

    res.json({ success: true, message: `Credentials sent to ${user.email}` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/users/:id — admin updates a user's email/password/sport
router.put('/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const { email, password, name, sport, sendEmail } = req.body;
    const update = {};
    if (name) update.name = name;
    if (email) update.email = email.trim().toLowerCase();
    if (sport) update.sport = sport;
    if (password) update.passwordHash = await bcrypt.hash(password, 10);

    const user = await User.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after' })
      .select('-passwordHash')
      .populate('teamId', 'name')
      .populate('playerId', 'name photo skills gender status isCaptain');
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (sendEmail && password) {
      await sendCaptainCredentials({
        name: user.name,
        email: user.email,
        password,
        teamName: user.teamId?.name || '',
        sport: user.sport || 'cricket',
      });
    }

    res.json({ user });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/users/:id — remove captain and restore linked player to available pool
router.delete('/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: 'Captain not found' });
    if (user.role !== 'captain') {
      return res.status(403).json({ error: 'Cannot delete non-captain users' });
    }

    // Unlink from any team
    await Team.updateMany({ captainId: user._id }, { $set: { captainId: null } });

    // Restore linked player back to available pool
    if (user.playerId) {
      await Player.findByIdAndUpdate(user.playerId, {
        isCaptain: false,
        captainId: null,
        status: 'available',
      });
    } else {
      await Player.updateMany(
        { captainId: user._id },
        { $set: { isCaptain: false, captainId: null, status: 'available' } }
      );
    }

    await User.findByIdAndDelete(user._id);
    const io = global._io;
    if (io) io.emit('players:updated', { sport: user.sport || 'cricket' });

    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
