import { Router } from 'express';
import Team from '../models/Team.js';
import User from '../models/User.js';
import Player from '../models/Player.js';
import AuctionSession from '../models/AuctionSession.js';
import AuctionLog from '../models/AuctionLog.js';
import { clearBiddingTimer } from './auction.js';
import { authMiddleware, adminOnly } from '../lib/auth.js';

const router = Router();

const POPULATE_CAPTAIN = {
  path: 'captainId',
  select: 'name email playerId',
  populate: { path: 'playerId', select: 'name photo skills gender' },
};

function getSportFilter(req) {
  const sport = req.query.sport || req.body?.sport || 'cricket';
  return sport === 'football'
    ? { sport: 'football' }
    : { $or: [{ sport: 'cricket' }, { sport: { $exists: false } }] };
}

// GET /api/teams
router.get('/', authMiddleware, async (req, res) => {
  try {
    const sportFilter = getSportFilter(req);
    if (req.user.role === 'captain') {
      const freshUser = await User.findById(req.user.id);
      const teamId = freshUser?.teamId;
      if (!teamId) return res.json({ teams: [] });
      const team = await Team.findOne({ _id: teamId, ...sportFilter }).populate(POPULATE_CAPTAIN);
      if (!team) return res.json({ teams: [] });

      const soldPlayers = await Player.find({
        ...sportFilter,
        status: 'sold',
        soldTo: team._id,
      }).select('name skills soldPrice photo isMysteryPlayer gender soldTo sport');

      const tObj = team.toObject ? team.toObject() : { ...team };
      tObj.players = soldPlayers;
      tObj.playerCount = soldPlayers.length;
      return res.json({ teams: [tObj] });
    }

    const teams = await Team.find(sportFilter).populate(POPULATE_CAPTAIN);
    const teamIds = teams.map(t => t._id);

    const soldPlayers = await Player.find({
      ...sportFilter,
      status: 'sold',
      soldTo: { $in: teamIds },
    }).select('name skills soldPrice photo isMysteryPlayer gender soldTo sport');

    const squadByTeam = new Map();
    for (const p of soldPlayers) {
      if (!p.soldTo) continue;
      const tId = p.soldTo.toString();
      if (!squadByTeam.has(tId)) squadByTeam.set(tId, []);
      squadByTeam.get(tId).push(p);
    }

    const sanitizedTeams = teams.map(t => {
      const tObj = t.toObject ? t.toObject() : { ...t };
      const teamSquad = squadByTeam.get(t._id.toString()) || [];
      tObj.players = teamSquad;
      tObj.playerCount = teamSquad.length;
      return tObj;
    });

    res.json({ teams: sanitizedTeams });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/teams/reset-all — Reset all teams, budgets, squads, and players for given sport
router.post('/reset-all', authMiddleware, adminOnly, async (req, res) => {
  try {
    const sport = req.query.sport === 'football' ? 'football' : 'cricket';
    const sportFilter = getSportFilter(req);
    const teams = await Team.find(sportFilter);

    // 1. Reset each team back to its starting budget and clear squad/tokens
    for (const team of teams) {
      const startingBudget = team.initialBudget || (team.budget || 0) + (team.pointsSpent || 0) || 1000;
      await Team.findByIdAndUpdate(team._id, {
        budget: startingBudget,
        initialBudget: startingBudget,
        pointsSpent: 0,
        playerCount: 0,
        players: [],
        revealTokens: 0,
        isLocked: false,
        lockReason: null,
        lockedAt: null,
      });
    }

    // 2. Reset all players belonging to this sport back to available
    await Player.updateMany(
      sportFilter,
      {
        status: 'available',
        soldTo: null,
        soldPrice: null,
        revealedTo: [],
      }
    );

    // 3. Close active/finalizing auction session for this sport
    clearBiddingTimer(sport);
    await AuctionSession.updateMany(
      { status: { $in: ['active', 'finalizing'] }, ...sportFilter },
      { status: 'closed' }
    );

    // 4. Log the reset event
    await AuctionLog.create({
      sport,
      action: 'teams_reset_all',
      details: `All ${teams.length} ${sport} teams reset to starting state by admin`,
    });

    // 5. Notify all connected sockets
    const io = global._io;
    if (io) {
      io.emit('auction:resale', { sport });
      io.emit('teams:reset', { sport, message: `All ${sport} teams have been reset to starting state` });
    }

    const updatedTeams = await Team.find(sportFilter).populate('players').populate(POPULATE_CAPTAIN);
    res.json({ success: true, message: `All ${sport} teams reset to starting state`, teams: updatedTeams });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/teams/:id/reset — Reset a single team to starting state
router.post('/:id/reset', authMiddleware, adminOnly, async (req, res) => {
  try {
    const team = await Team.findById(req.params.id);
    if (!team) return res.status(404).json({ error: 'Team not found' });

    // 1. Release all players belonging to this team back to available
    await Player.updateMany(
      { soldTo: team._id, isCaptain: { $ne: true } },
      {
        status: 'available',
        soldTo: null,
        soldPrice: null,
      }
    );

    // 2. Restore budget to starting
    const startingBudget = team.initialBudget || (team.budget || 0) + (team.pointsSpent || 0) || 1000;
    const updatedTeam = await Team.findByIdAndUpdate(
      team._id,
      {
        budget: startingBudget,
        initialBudget: startingBudget,
        pointsSpent: 0,
        playerCount: 0,
        players: [],
        revealTokens: 0,
        isLocked: false,
        lockReason: null,
        lockedAt: null,
      },
      { returnDocument: 'after' }
    ).populate('players').populate(POPULATE_CAPTAIN);

    // 3. Log event
    await AuctionLog.create({
      teamId: team._id,
      sport: team.sport || 'cricket',
      action: 'team_reset',
      details: `Team ${team.name} reset to starting state`,
    });

    const io = global._io;
    if (io) {
      io.emit('auction:resale', { sport: team.sport });
      io.emit('teams:reset', { sport: team.sport, teamId: team._id.toString() });
    }

    res.json({ success: true, team: updatedTeam });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/teams/:id/add-token
router.post('/:id/add-token', authMiddleware, adminOnly, async (req, res) => {
  try {
    const team = await Team.findByIdAndUpdate(
      req.params.id,
      { $inc: { revealTokens: 1 } },
      { returnDocument: 'after' }
    );
    if (!team) return res.status(404).json({ error: 'Team not found' });
    const io = global._io;
    if (io) io.emit('team:token_added', { teamId: team._id.toString(), revealTokens: team.revealTokens });
    res.json({ team });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/teams/:teamId/remove-player/:playerId
router.post('/:teamId/remove-player/:playerId', authMiddleware, adminOnly, async (req, res) => {
  try {
    const { teamId, playerId } = req.params;
    const team = await Team.findById(teamId);
    if (!team) return res.status(404).json({ error: 'Team not found' });

    const player = await Player.findById(playerId);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    if (player.soldTo?.toString() !== teamId)
      return res.status(400).json({ error: 'Player does not belong to this team' });

    const refund = player.soldPrice || 0;

    await Team.findByIdAndUpdate(teamId, {
      $pull: { players: player._id },
      $inc: { budget: refund, pointsSpent: -refund, playerCount: -1 },
    });

    await Player.findByIdAndUpdate(playerId, { status: 'resold', soldTo: null, soldPrice: null });

    await AuctionLog.create({ playerId, teamId, sport: team.sport || 'cricket', action: 'resale_triggered', amount: refund });

    const io = global._io;
    if (io) {
      io.emit('auction:resale', { player, team, sport: team.sport });
      io.emit('teams:reset', { sport: team.sport, teamId: team._id.toString() });
    }

    res.json({ success: true, refund });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/teams/:teamId/add-player — Admin manually assigns a player to a team with a specified price
router.post('/:teamId/add-player', authMiddleware, adminOnly, async (req, res) => {
  try {
    const { teamId } = req.params;
    const { playerId, price } = req.body;

    if (!playerId) {
      return res.status(400).json({ error: 'Player ID is required' });
    }

    const team = await Team.findById(teamId);
    if (!team) {
      return res.status(404).json({ error: 'Team not found' });
    }

    // Check squad capacity
    const currentSquadCount = await Player.countDocuments({ status: 'sold', soldTo: team._id });
    const maxCapacity = team.teamSize || 7;
    if (currentSquadCount >= maxCapacity) {
      return res.status(400).json({ error: `Team squad is full (${maxCapacity}/${maxCapacity})` });
    }

    const player = await Player.findById(playerId);
    if (!player) {
      return res.status(404).json({ error: 'Player not found' });
    }
    if (player.isCaptain || player.status === 'captain') {
      return res.status(400).json({ error: 'This player is already a team captain' });
    }

    // Ensure sport match
    const playerSport = player.sport || 'cricket';
    const teamSport = team.sport || 'cricket';
    if (playerSport !== teamSport) {
      return res.status(400).json({ error: `Sport mismatch: player is ${playerSport}, but team is ${teamSport}` });
    }

    // Ensure player is not already sold to another team
    if (player.status === 'sold' && player.soldTo && player.soldTo.toString() !== team._id.toString()) {
      return res.status(400).json({ error: 'Player is already sold to another team' });
    }

    // Safety: ensure player is not currently on active auction block
    const activeSession = await AuctionSession.findOne({
      playerId: player._id,
      status: { $in: ['active', 'finalizing'] },
    });
    if (activeSession) {
      return res.status(400).json({ error: 'Player is currently on the active bidding block' });
    }

    const finalPrice = Math.max(0, Number(price) !== undefined && !isNaN(Number(price)) ? Number(price) : (player.basePrice || 20));

    // Check budget
    if (team.budget < finalPrice) {
      return res.status(400).json({ error: `Insufficient budget: team has ${team.budget} pts, but player costs ${finalPrice} pts` });
    }

    // Pull from any other team's players array if present
    await Team.updateMany(
      { _id: { $ne: team._id }, players: player._id },
      { $pull: { players: player._id } }
    );

    // Update team
    const updatedTeam = await Team.findByIdAndUpdate(
      team._id,
      {
        $addToSet: { players: player._id },
        $inc: { budget: -finalPrice, pointsSpent: finalPrice, playerCount: 1 },
      },
      { returnDocument: 'after' }
    ).populate('players').populate(POPULATE_CAPTAIN);

    // Update player
    const updatedPlayer = await Player.findByIdAndUpdate(
      player._id,
      {
        status: 'sold',
        soldTo: team._id,
        soldPrice: finalPrice,
      },
      { returnDocument: 'after' }
    );

    // Audit log
    await AuctionLog.create({
      playerId: player._id,
      teamId: team._id,
      sport: team.sport || 'cricket',
      action: 'sold',
      amount: finalPrice,
      details: `Admin manually added ${player.name} to ${team.name} for ${finalPrice} pts`,
    });

    // Notify sockets
    const io = global._io;
    if (io) {
      io.emit('auction:sold', {
        player: updatedPlayer,
        team: updatedTeam,
        teamName: team.name,
        amount: finalPrice,
        sport: team.sport,
      });
      io.emit('teams:reset', { sport: team.sport, teamId: team._id.toString() });
    }

    res.json({
      success: true,
      message: `${player.name} added to ${team.name} for ${finalPrice} pts`,
      team: updatedTeam,
      player: updatedPlayer,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/teams/captain-resell & POST /api/teams/resell-player — Captain resells a player back to the auction pool to recover points
const handleCaptainResell = async (req, res) => {
  try {
    const { playerId } = req.body;
    if (!playerId) return res.status(400).json({ error: 'Player ID required' });

    // 1. Identify captain's team
    let teamId = req.user.teamId || req.body.teamId;
    if (!teamId && req.user.id) {
      const u = await User.findById(req.user.id);
      teamId = u?.teamId;
    }
    if (!teamId && req.user.role === 'admin' && req.body.teamId) {
      teamId = req.body.teamId;
    }
    if (!teamId) return res.status(403).json({ error: 'Only assigned captains or admins can resell players' });

    const team = await Team.findById(teamId);
    if (!team) return res.status(404).json({ error: 'Team not found' });

    // 2. Find and validate player
    const player = await Player.findById(playerId);
    if (!player) return res.status(404).json({ error: 'Player not found' });

    if (player.soldTo?.toString() !== team._id.toString()) {
      return res.status(400).json({ error: 'This player does not belong to your team squad' });
    }

    // For captains, strictly enforce that ONLY their highest-point squad player can be resold
    if (req.user.role === 'captain') {
      const squadPlayers = await Player.find({ status: 'sold', soldTo: team._id });
      const maxPrice = Math.max(...squadPlayers.map(p => p.soldPrice || 0), 0);
      if ((player.soldPrice || 0) < maxPrice) {
        return res.status(400).json({
          error: `Only your highest-bid squad player (${maxPrice} pts) can be resold to the pool`,
        });
      }
    }

    // Safety: ensure this player is not currently on the active auction block
    const activeSession = await AuctionSession.findOne({
      playerId: player._id,
      status: { $in: ['active', 'finalizing'] },
    });
    if (activeSession) {
      return res.status(400).json({ error: 'Cannot resell a player currently on the bidding block' });
    }

    const refund = player.soldPrice || player.basePrice || 0;

    // 3. Remove player from team and refund points
    await Team.findByIdAndUpdate(team._id, {
      $pull: { players: player._id },
      $inc: { budget: refund, pointsSpent: -refund, playerCount: -1 },
    });

    // 4. Return player to resale pool
    await Player.findByIdAndUpdate(playerId, {
      status: 'resold',
      soldTo: null,
      soldPrice: null,
    });

    // 5. Audit log
    await AuctionLog.create({
      playerId: player._id,
      teamId: team._id,
      sport: team.sport || 'cricket',
      action: 'resale_triggered',
      amount: refund,
      details: `${team.name} resold ${player.name} to pool for ${refund} pts refund`,
    });

    // 6. Broadcast via Socket.IO
    const io = global._io;
    if (io) {
      io.emit('auction:resale', { player, team, sport: team.sport });
      io.emit('teams:reset', { sport: team.sport, teamId: team._id.toString() });
    }

    res.json({
      success: true,
      message: `${player.name} returned to resale pool. ${refund} pts refunded!`,
      refund,
      player,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

router.post('/captain-resell', authMiddleware, handleCaptainResell);
router.post('/resell-player', authMiddleware, handleCaptainResell);

// POST /api/teams
router.post('/', authMiddleware, adminOnly, async (req, res) => {
  try {
    const sport = req.body.sport === 'football' ? 'football' : 'cricket';
    const initialBudget = req.body.budget !== undefined && req.body.budget !== '' ? Number(req.body.budget) : 1000;
    const teamSize = Math.max(1, Number(req.body.teamSize) || 7);
    const captainId = req.body.captainId || null;

    if (captainId) {
      const cap = await User.findById(captainId);
      if (!cap || cap.role !== 'captain') {
        return res.status(400).json({ error: 'Selected captain is invalid' });
      }
      if ((cap.sport || 'cricket') !== sport) {
        return res.status(400).json({ error: `Captain sport (${cap.sport || 'cricket'}) does not match team sport (${sport})` });
      }
      if (cap.teamId) {
        return res.status(400).json({ error: 'This captain is already assigned to another team' });
      }
    }

    const team = await Team.create({
      name: req.body.name,
      logo: req.body.logo || '',
      captainId,
      budget: initialBudget,
      initialBudget,
      teamSize,
      sport,
    });
    if (captainId) {
      await User.findByIdAndUpdate(captainId, { teamId: team._id });
    }
    const populatedTeam = await Team.findById(team._id).populate(POPULATE_CAPTAIN);
    res.status(201).json({ team: populatedTeam });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/teams/:id
router.put('/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const oldTeam = await Team.findById(req.params.id);
    if (!oldTeam) return res.status(404).json({ error: 'Team not found' });

    const oldCaptain = oldTeam.captainId?.toString() || null;
    const newCaptain = req.body.captainId ? req.body.captainId.toString() : null;

    if (newCaptain && newCaptain !== oldCaptain) {
      const cap = await User.findById(newCaptain);
      if (!cap || cap.role !== 'captain') {
        return res.status(400).json({ error: 'Selected captain is invalid' });
      }
      const teamSport = oldTeam.sport || 'cricket';
      if ((cap.sport || 'cricket') !== teamSport) {
        return res.status(400).json({ error: `Captain sport (${cap.sport || 'cricket'}) does not match team sport (${teamSport})` });
      }
      if (cap.teamId && cap.teamId.toString() !== oldTeam._id.toString()) {
        return res.status(400).json({ error: 'This captain is already assigned to another team' });
      }
    }

    const updatePayload = { ...req.body, captainId: newCaptain };
    const team = await Team.findByIdAndUpdate(req.params.id, updatePayload, { returnDocument: 'after' }).populate(POPULATE_CAPTAIN);

    if (oldCaptain !== newCaptain) {
      if (oldCaptain) await User.findByIdAndUpdate(oldCaptain, { teamId: null });
      if (newCaptain) await User.findByIdAndUpdate(newCaptain, { teamId: team._id });
    } else if (newCaptain) {
      await User.findByIdAndUpdate(newCaptain, { teamId: team._id });
    }

    const io = global._io;
    if (io && newCaptain) io.emit('team:assigned', { captainId: newCaptain, teamId: team._id.toString() });

    res.json({ team });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/teams/:id
router.delete('/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const team = await Team.findById(req.params.id);
    if (!team) return res.status(404).json({ error: 'Team not found' });

    await Player.updateMany(
      { soldTo: req.params.id, isCaptain: { $ne: true } },
      { status: 'available', soldTo: null, soldPrice: null }
    );

    await Team.findByIdAndDelete(req.params.id);
    await User.updateMany({ teamId: req.params.id }, { teamId: null });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
