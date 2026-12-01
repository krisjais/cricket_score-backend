/**
 * Match service — all admin scoring operations with validation.
 * Every mutation re-syncs the match state machine and broadcasts fresh
 * payloads over Socket.IO so audience scoreboards update in real time.
 */
import { db, PlayerMatchStat } from './db'
import { rebuildCareerStatsForPlayers, verifyMatchAndSyncStats } from './stats-service'
import {
  BallData,
  BallEventInput,
  buildResultText,
  computeInnings,
  isAllOut,
  maxOversPerBowler,
  maxWicketsFor,
  validateBallInput,
} from './cricket'
import {
  buildMatchPayload,
  teamLite,
  MatchSummary,
  buildMatchSummaries,
  loadSquads,
  syncMatchState,
  type MatchStatePayload,
} from './match-state'
import { emitToRoom } from './broadcast'

export async function emitMatchUpdate(matchId: string): Promise<MatchStatePayload> {
  return await syncAndEmit(matchId)
}

interface InningsRow {
  id: string
  number: number
  battingTeamId: string
  bowlingTeamId: string
  status: string
  currentStrikerId: string | null
  currentNonStrikerId: string | null
  currentBowlerId: string | null
  balls: Array<{
    id: string
    sequence: number
    overNumber: number
    strikerId: string
    nonStrikerId: string
    bowlerId: string
    runsOffBat: number
    extraType: string | null
    extraRuns: number
    isLegal: boolean
    isWicket: boolean
    wicketType: string | null
    dismissedId: string | null
    assistId: string | null
    createdAt: Date
  }>
}

async function loadMatchWithInnings(matchId: string) {
  return db.match.findUnique({
    where: { id: matchId },
    include: { innings: { include: { balls: { orderBy: { sequence: 'asc' } } } } },
  })
}

function toBallData(b: InningsRow['balls'][number]): BallData {
  return {
    id: b.id,
    sequence: b.sequence,
    overNumber: b.overNumber,
    strikerId: b.strikerId,
    nonStrikerId: b.nonStrikerId,
    bowlerId: b.bowlerId,
    runsOffBat: b.runsOffBat,
    extraType: b.extraType as BallData['extraType'],
    extraRuns: b.extraRuns,
    isLegal: b.isLegal,
    isWicket: b.isWicket,
    wicketType: b.wicketType,
    dismissedId: b.dismissedId,
    assistId: b.assistId,
    createdAt: b.createdAt.toISOString(),
  }
}

const playerLite = (p: { id: string; name: string; jerseyNumber: number | null; role: string }) => ({
  id: p.id,
  name: p.name,
  jerseyNumber: p.jerseyNumber,
  role: p.role,
})

/** Derived live state of the innings that is currently being scored. */
export function currentInningsState(
  innings: InningsRow,
  battingPlayers: { id: string }[],
  bowlingPlayers: { id: string }[],
  totalOvers: number
) {
  const balls = innings.balls.map(toBallData)
  const stats = computeInnings(
    {
      inningsId: innings.id,
      number: innings.number,
      battingTeamId: innings.battingTeamId,
      bowlingTeamId: innings.bowlingTeamId,
      status: innings.status,
      currentStrikerId: innings.currentStrikerId,
      currentNonStrikerId: innings.currentNonStrikerId,
      currentBowlerId: innings.currentBowlerId,
    },
    balls,
    battingPlayers as never,
    bowlingPlayers as never,
    totalOvers
  )
  return { balls, stats, live: stats.live }
}

export class MatchError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

async function requireMatch(matchId: string) {
  const match = await loadMatchWithInnings(matchId)
  if (!match) throw new MatchError('Match not found', 404)
  return match
}

async function requireSquads(match: {
  teamAId: string
  teamBId: string
  seasonId?: string | null
  playingXIA?: string[]
  playingXIB?: string[]
  innings?: any[]
}) {
  const { teamA, teamB } = await loadSquads(match)
  if (!teamA || !teamB) throw new MatchError('Match teams not found', 404)
  return { teamA, teamB }
}

async function liveInningsOf(match: NonNullable<Awaited<ReturnType<typeof loadMatchWithInnings>>>) {
  const innings = match.innings.find((i: InningsRow) => i.number === match.currentInnings)
  if (!innings) throw new MatchError('No innings in progress')
  if (innings.status !== 'IN_PROGRESS') throw new MatchError('This innings is already over')
  const { teamA, teamB } = await requireSquads(match)
  const battingTeam = innings.battingTeamId === teamA.id ? teamA : teamB
  const bowlingTeam = innings.bowlingTeamId === teamA.id ? teamA : teamB
  const { balls, stats, live } = currentInningsState(
    innings as InningsRow,
    battingTeam.players,
    bowlingTeam.players,
    match.totalOvers
  )
  if (!live) throw new MatchError('Innings is not live')
  return { innings: innings as InningsRow, battingTeam, bowlingTeam, balls, stats, live, teamA, teamB }
}

// ---------------------------------------------------------------------------
// Toss
// ---------------------------------------------------------------------------

export async function setToss(
  matchId: string,
  input: { tossWinnerId?: string; decision?: string }
): Promise<MatchSummary> {
  const match = await requireMatch(matchId)
  if (!['SCHEDULED', 'TOSS_DONE'].includes(match.status))
    throw new MatchError('Toss can only be set before the match starts')
  const { teamA, teamB } = await requireSquads(match)
  const tossWinnerId = input.tossWinnerId
  if (tossWinnerId !== teamA.id && tossWinnerId !== teamB.id)
    throw new MatchError('Toss winner must be one of the playing teams')
  const decision = input.decision === 'BAT' || input.decision === 'BOWL' ? input.decision : null
  if (!decision) throw new MatchError('Toss decision must be BAT or BOWL')
  const battingFirstId = decision === 'BAT' ? tossWinnerId : tossWinnerId === teamA.id ? teamB.id : teamA.id
  await db.match.update({
    where: { id: matchId },
    data: { status: 'TOSS_DONE', tossWinnerId, tossDecision: decision, battingFirstId },
  })
  await emitMatchUpdate(matchId)
  return (await buildMatchPayload(matchId))!.match
}

// ---------------------------------------------------------------------------
// Start match (innings 1)
// ---------------------------------------------------------------------------

export async function startMatch(
  matchId: string,
  input: {
    strikerId?: string
    nonStrikerId?: string
    bowlerId?: string
    mainUmpire?: any
    legUmpire?: any
  }
): Promise<void> {
  const match = await requireMatch(matchId)
  if (match.status !== 'TOSS_DONE')
    throw new MatchError('Set the toss result before starting the match')
  if (!match.battingFirstId) throw new MatchError('Toss result is incomplete')
  const { teamA, teamB } = await requireSquads(match)
  const battingTeam = match.battingFirstId === teamA.id ? teamA : teamB
  const bowlingTeam = match.battingFirstId === teamA.id ? teamB : teamA

  const { strikerId, nonStrikerId, bowlerId } = input
  if (!strikerId || !nonStrikerId || !bowlerId) throw new MatchError('Two openers and the opening bowler are required')
  if (strikerId === nonStrikerId) throw new MatchError('Openers must be different players')
  const batIds = new Set(battingTeam.players.map((p) => p.id))
  const bowlIds = new Set(bowlingTeam.players.map((p) => p.id))
  if (!batIds.has(strikerId) || !batIds.has(nonStrikerId))
    throw new MatchError('Openers must belong to the batting team')
  if (!bowlIds.has(bowlerId)) throw new MatchError('Opening bowler must belong to the bowling team')
  if (battingTeam.players.length < 2) throw new MatchError('Batting team needs at least 2 players')
  if (bowlingTeam.players.length < 1) throw new MatchError('Bowling team needs at least 1 player')

  const mainUmpire = input.mainUmpire !== undefined ? input.mainUmpire : ((match as any).mainUmpire ?? null)
  const legUmpire = input.legUmpire !== undefined ? input.legUmpire : ((match as any).legUmpire ?? null)

  await db.innings.create({
    data: {
      matchId,
      number: 1,
      battingTeamId: battingTeam.id,
      bowlingTeamId: bowlingTeam.id,
      status: 'IN_PROGRESS',
      currentStrikerId: strikerId,
      currentNonStrikerId: nonStrikerId,
      currentBowlerId: bowlerId,
      mainUmpire,
      legUmpire,
    },
  })
  await db.match.update({
    where: { id: matchId },
    data: {
      status: 'LIVE',
      currentInnings: 1,
      startedAt: new Date(),
      ...(input.mainUmpire !== undefined ? { mainUmpire: input.mainUmpire } : {}),
      ...(input.legUmpire !== undefined ? { legUmpire: input.legUmpire } : {}),
    },
  })
  await emitMatchUpdate(matchId)
}

// ---------------------------------------------------------------------------
// Start innings 2
// ---------------------------------------------------------------------------

export async function startInnings2(
  matchId: string,
  input: {
    strikerId?: string
    nonStrikerId?: string
    bowlerId?: string
    mainUmpire?: any
    legUmpire?: any
  }
): Promise<void> {
  const match = await requireMatch(matchId)
  if (match.status !== 'INNINGS_BREAK')
    throw new MatchError('Second innings can only start after the first innings ends')
  const innings1 = match.innings.find((i: InningsRow) => i.number === 1)
  if (!innings1) throw new MatchError('First innings missing')
  const { teamA, teamB } = await requireSquads(match)
  const battingTeam = innings1.bowlingTeamId === teamA.id ? teamA : teamB
  const bowlingTeam = innings1.battingTeamId === teamA.id ? teamA : teamB

  const { strikerId, nonStrikerId, bowlerId } = input
  if (!strikerId || !nonStrikerId || !bowlerId) throw new MatchError('Two openers and the opening bowler are required')
  if (strikerId === nonStrikerId) throw new MatchError('Openers must be different players')
  const batIds = new Set(battingTeam.players.map((p) => p.id))
  const bowlIds = new Set(bowlingTeam.players.map((p) => p.id))
  if (!batIds.has(strikerId) || !batIds.has(nonStrikerId))
    throw new MatchError('Openers must belong to the batting team')
  if (!bowlIds.has(bowlerId)) throw new MatchError('Opening bowler must belong to the bowling team')

  // Umpires switch after every innings! Previous leg umpire becomes main, previous main becomes leg.
  const inn1Main = (innings1 as any).mainUmpire ?? (match as any).mainUmpire ?? null
  const inn1Leg = (innings1 as any).legUmpire ?? (match as any).legUmpire ?? null

  const switchedMain = inn1Leg
  const switchedLeg = inn1Main

  const finalMain = input.mainUmpire !== undefined ? input.mainUmpire : switchedMain
  const finalLeg = input.legUmpire !== undefined ? input.legUmpire : switchedLeg

  await db.innings.create({
    data: {
      matchId,
      number: 2,
      battingTeamId: battingTeam.id,
      bowlingTeamId: bowlingTeam.id,
      status: 'IN_PROGRESS',
      currentStrikerId: strikerId,
      currentNonStrikerId: nonStrikerId,
      currentBowlerId: bowlerId,
      mainUmpire: finalMain,
      legUmpire: finalLeg,
    },
  })
  await db.match.update({
    where: { id: matchId },
    data: {
      status: 'LIVE',
      currentInnings: 2,
      mainUmpire: finalMain,
      legUmpire: finalLeg,
    },
  })
  await emitMatchUpdate(matchId)
}

// ---------------------------------------------------------------------------
// Record a delivery
// ---------------------------------------------------------------------------

export async function recordBall(matchId: string, input: BallEventInput): Promise<MatchStatePayload> {
  const match = await requireMatch(matchId)
  if (match.status !== 'LIVE') throw new MatchError('Scoring is only allowed while the match is LIVE')
  const ctx = await liveInningsOf(match)

  const validationError = validateBallInput(input)
  if (validationError) throw new MatchError(validationError)
  if (ctx.live.overComplete) throw new MatchError('Over complete — select the bowler for the next over first')
  if (ctx.live.needsNewBatsman) throw new MatchError('Select the new batsman first')

  // effective crease state: innings fields (authoritative incl. new-batsman selection)
  const strikerId = ctx.innings.currentStrikerId ?? ctx.live.strikerId
  const nonStrikerId = ctx.innings.currentNonStrikerId ?? ctx.live.nonStrikerId
  const bowlerId = ctx.innings.currentBowlerId ?? ctx.live.bowlerId
  if (!strikerId || !nonStrikerId || !bowlerId)
    throw new MatchError('Batsmen or bowler are not set')

  // wicket specifics
  let dismissedId: string | null = null
  let assistId: string | null = null
  if (input.wicketType) {
    if (input.wicketType === 'RUN_OUT') {
      dismissedId = input.dismissedId ?? strikerId
      if (dismissedId !== strikerId && dismissedId !== nonStrikerId)
        throw new MatchError('Dismissed player must be one of the two batsmen at the crease')
    } else {
      dismissedId = strikerId // bowled/caught/lbw/stumped/hit-wicket dismiss the striker
    }
    if (['CAUGHT', 'RUN_OUT', 'STUMPED'].includes(input.wicketType)) {
      assistId = input.assistId ?? null
      if (assistId) {
        const bowlIds = new Set(ctx.bowlingTeam.players.map((p) => p.id))
        if (!bowlIds.has(assistId)) throw new MatchError('Fielder must belong to the bowling team')
      }
    }
    const dismissedIdsSoFar = new Set<string>()
    for (const b of ctx.stats.batting) if (b.out) dismissedIdsSoFar.add(b.id)
    if (dismissedIdsSoFar.has(dismissedId)) throw new MatchError('This player is already out')
  }

  const legalBallsBefore = ctx.stats.legalBalls
  const overNumber = Math.floor(legalBallsBefore / 6)
  const sequence = (ctx.innings.balls[ctx.innings.balls.length - 1]?.sequence ?? 0) + 1
  const isLegal = input.extraType !== 'WIDE' && input.extraType !== 'NO_BALL'

  const ball = await db.ball.create({
    data: {
      inningsId: ctx.innings.id,
      sequence,
      overNumber,
      strikerId,
      nonStrikerId,
      bowlerId,
      runsOffBat: input.runsOffBat ?? 0,
      extraType: input.extraType,
      extraRuns: input.extraRuns ?? 0,
      isLegal,
      isWicket: !!input.wicketType,
      wicketType: input.wicketType ?? null,
      dismissedId,
      assistId,
    },
  })

  // ---- advance innings state (mirrors engine rules) ----
  let newStriker = strikerId
  let newNonStriker = nonStrikerId
  if (input.extraType === 'WIDE') {
    if ((input.extraRuns - 1) % 2 === 1) [newStriker, newNonStriker] = [newNonStriker, newStriker]
  } else if (input.extraType === 'NO_BALL') {
    if ((input.runsOffBat + input.extraRuns - 1) % 2 === 1) [newStriker, newNonStriker] = [newNonStriker, newStriker]
  } else if (input.extraType === 'BYE' || input.extraType === 'LEG_BYE') {
    if ((input.extraRuns ?? 0) % 2 === 1) [newStriker, newNonStriker] = [newNonStriker, newStriker]
  } else {
    if ((input.runsOffBat ?? 0) % 2 === 1) [newStriker, newNonStriker] = [newNonStriker, newStriker]
  }
  const legalInThisOver = ctx.balls.filter((b) => b.overNumber === overNumber && b.isLegal).length + (isLegal ? 1 : 0)
  const overComplete = legalInThisOver >= 6
  if (overComplete) [newStriker, newNonStriker] = [newNonStriker, newStriker]
  if (ball.isWicket && dismissedId) {
    if (dismissedId === newStriker) newStriker = ''
    else if (dismissedId === newNonStriker) newNonStriker = ''
  }
  await db.innings.update({
    where: { id: ctx.innings.id },
    data: {
      currentStrikerId: newStriker || null,
      currentNonStrikerId: newNonStriker || null,
      currentBowlerId: overComplete ? null : bowlerId,
    },
  })

  return await syncAndEmit(matchId)
}

// ---------------------------------------------------------------------------
// Undo last delivery
// ---------------------------------------------------------------------------

export async function undoLastBall(matchId: string): Promise<MatchStatePayload> {
  const match = await requireMatch(matchId)
  if (!['LIVE', 'INNINGS_BREAK', 'COMPLETED'].includes(match.status))
    throw new MatchError('Undo is not available for this match state')
  const innings = match.innings.find((i: InningsRow) => i.number === match.currentInnings)
  if (!innings) throw new MatchError('No innings to undo')
  const last = [...innings.balls].sort((a, b) => b.sequence - a.sequence)[0]
  if (!last) throw new MatchError('Nothing to undo')

  await db.ball.delete({ where: { id: last.id } })

  // restore innings state to what it was BEFORE that delivery
  const reopen =
    innings.status === 'COMPLETED' || ['INNINGS_BREAK', 'COMPLETED'].includes(match.status)
  const inningsUpdate: Record<string, unknown> = {
    currentStrikerId: last.strikerId,
    currentNonStrikerId: last.nonStrikerId,
    currentBowlerId: last.bowlerId,
  }
  if (innings.status === 'COMPLETED') inningsUpdate.status = 'IN_PROGRESS'
  await db.innings.update({ where: { id: innings.id }, data: inningsUpdate })

  const matchUpdate: Record<string, unknown> = {}
  const wasCompleted = match.status === 'COMPLETED'
  if (reopen) {
    matchUpdate.status = 'LIVE'
    matchUpdate.resultText = null
    matchUpdate.winnerId = null
    matchUpdate.endedAt = null
    if (wasCompleted) matchUpdate.scorecardStatus = 'DRAFT'
    if (match.currentInnings === 1) matchUpdate.target = null
  }
  if (Object.keys(matchUpdate).length > 0) {
    await db.match.update({ where: { id: matchId }, data: matchUpdate })
  }
  if (reopen && wasCompleted) {
    const existingStats = await PlayerMatchStat.find({ matchId }).select({ playerId: 1 }).lean()
    if (existingStats.length > 0) {
      await PlayerMatchStat.deleteMany({ matchId })
      await rebuildCareerStatsForPlayers(existingStats.map((s) => s.playerId)).catch((err) =>
        console.error('[Undo Stats Rebuild Error]', err)
      )
    }
  }
  return await syncAndEmit(matchId)
}

// ---------------------------------------------------------------------------
// State actions (new batsman, new bowler, swap, pause, end innings, abandon)
// ---------------------------------------------------------------------------

export type MatchAction =
  | 'NEW_BATSMAN'
  | 'NEW_BOWLER'
  | 'SWAP_STRIKE'
  | 'PAUSE'
  | 'RESUME'
  | 'END_INNINGS'
  | 'END_MATCH'
  | 'ABANDON'

export async function applyAction(
  matchId: string,
  action: MatchAction,
  input: { playerId?: string } = {}
): Promise<MatchStatePayload> {
  const match = await requireMatch(matchId)

  switch (action) {
    case 'NEW_BATSMAN': {
      if (match.status !== 'LIVE') throw new MatchError('Match is not live')
      const ctx = await liveInningsOf(match)
      if (!ctx.live.needsNewBatsman) throw new MatchError('No batsman selection is pending')
      const pid = input.playerId
      if (!pid) throw new MatchError('Select a player')
      const atCrease = new Set([ctx.live.strikerId, ctx.live.nonStrikerId].filter(Boolean) as string[])
      const batIds = new Set(ctx.battingTeam.players.map((p) => p.id))
      if (!batIds.has(pid)) throw new MatchError('Player must belong to the batting team')
      if (atCrease.has(pid)) throw new MatchError('Player is already at the crease')
      const card = ctx.stats.batting.find((b) => b.id === pid)
      if (card?.out) throw new MatchError('This player is already out')
      const field = ctx.live.needsNewBatsman === 'STRIKER' ? 'currentStrikerId' : 'currentNonStrikerId'
      await db.innings.update({ where: { id: ctx.innings.id }, data: { [field]: pid } })
      break
    }
    case 'NEW_BOWLER': {
      if (match.status !== 'LIVE') throw new MatchError('Match is not live')
      const ctx = await liveInningsOf(match)
      const pid = input.playerId
      if (!pid) throw new MatchError('Select a player')
      const bowlIds = new Set(ctx.bowlingTeam.players.map((p) => p.id))
      if (!bowlIds.has(pid)) throw new MatchError('Player must belong to the bowling team')
      if (ctx.live.overComplete && ctx.live.lastOverBowlerId === pid)
        throw new MatchError('This bowler bowled the previous over')
      const maxOvers = maxOversPerBowler(match.totalOvers, (match as any).maxOversPerBowler)
      const maxBowlersWithMax =
        (match as any).maxBowlersWithMaxOvers !== undefined && (match as any).maxBowlersWithMaxOvers !== null
          ? Number((match as any).maxBowlersWithMaxOvers)
          : null

      const card = ctx.stats.bowling.find((b) => b.id === pid)
      const completeOvers = card ? Math.floor(card.legalBalls / 6) : 0
      const partialBalls = card ? card.legalBalls % 6 : 0
      if (partialBalls === 0 && completeOvers >= maxOvers)
        throw new MatchError(`${maxOvers}-over limit reached for this bowler`)

      if (maxBowlersWithMax !== null && partialBalls === 0 && completeOvers >= Math.max(1, maxOvers - 1)) {
        let otherBowlersWithMaxCount = 0
        for (const b of ctx.stats.bowling) {
          if (b.id !== pid && Math.floor(b.legalBalls / 6) >= maxOvers) {
            otherBowlersWithMaxCount++
          }
        }
        if (otherBowlersWithMaxCount >= maxBowlersWithMax) {
          throw new MatchError(
            `Only ${maxBowlersWithMax} bowler(s) can bowl ${maxOvers} overs. Quota already reached.`
          )
        }
      }
      await db.innings.update({ where: { id: ctx.innings.id }, data: { currentBowlerId: pid } })
      break
    }
    case 'SWAP_STRIKE': {
      if (match.status !== 'LIVE') throw new MatchError('Match is not live')
      const ctx = await liveInningsOf(match)
      const s = ctx.innings.currentStrikerId ?? ctx.live.strikerId
      const n = ctx.innings.currentNonStrikerId ?? ctx.live.nonStrikerId
      if (!s || !n) throw new MatchError('Both batsmen must be set')
      await db.innings.update({
        where: { id: ctx.innings.id },
        data: { currentStrikerId: n, currentNonStrikerId: s },
      })
      break
    }
    case 'PAUSE': {
      if (match.status !== 'LIVE') throw new MatchError('Match is not live')
      await db.match.update({ where: { id: matchId }, data: { status: 'PAUSED' } })
      break
    }
    case 'RESUME': {
      if (match.status !== 'PAUSED') throw new MatchError('Match is not paused')
      await db.match.update({ where: { id: matchId }, data: { status: 'LIVE' } })
      break
    }
    case 'END_INNINGS': {
      if (match.status !== 'LIVE') throw new MatchError('Match is not live')
      const ctx = await liveInningsOf(match)
      await db.innings.update({ where: { id: ctx.innings.id }, data: { status: 'COMPLETED' } })
      if (match.currentInnings === 1) {
        await db.match.update({
          where: { id: matchId },
          data: { status: 'INNINGS_BREAK', target: ctx.stats.runs + 1 },
        })
      } else {
        // innings 2 declared: finalize the match from current scores
        const { teamA, teamB } = await requireSquads(match)
        const inn1 = match.innings.find((i: InningsRow) => i.number === 1)!
        const stats1 = computeInnings(
          {
            inningsId: inn1.id,
            number: 1,
            battingTeamId: inn1.battingTeamId,
            bowlingTeamId: inn1.bowlingTeamId,
            status: inn1.status,
            currentStrikerId: inn1.currentStrikerId,
            currentNonStrikerId: inn1.currentNonStrikerId,
            currentBowlerId: inn1.currentBowlerId,
          },
          inn1.balls.map(toBallData),
          (inn1.battingTeamId === teamA.id ? teamA.players : teamB.players).map(playerLite),
          (inn1.bowlingTeamId === teamA.id ? teamA.players : teamB.players).map(playerLite),
          match.totalOvers
        )
        const battingTeam2 = ctx.battingTeam
        const { text, winnerId } = buildResultText(
          stats1,
          ctx.stats,
          battingTeam2.players.length,
          (id) => (id === teamA.id ? teamA.name : teamB.name)
        )
        await db.match.update({
          where: { id: matchId },
          data: { status: 'COMPLETED', resultText: text, winnerId, endedAt: new Date() },
        })
        await verifyMatchAndSyncStats(matchId, {
          type: 'SYSTEM',
          id: 'system',
          name: 'Match Completion Auto-Sync',
        }).catch((err) => console.error('[Stats Auto-Sync Error]', err))
      }
      break
    }
    case 'END_MATCH': {
      if (['COMPLETED', 'ABANDONED'].includes(match.status)) {
        if (!match.endedAt) {
          await db.match.update({ where: { id: matchId }, data: { endedAt: new Date() } })
        }
        break
      }
      const { teamA, teamB } = await requireSquads(match)
      const nameOf = (id: string) => (id === teamA.id ? teamA.name : teamB.name)

      // Mark in-progress innings as completed
      const currentInn = match.innings.find((i: InningsRow) => i.status === 'IN_PROGRESS')
      if (currentInn) {
        await db.innings.update({ where: { id: currentInn.id }, data: { status: 'COMPLETED' } })
      }

      const inn1 = match.innings.find((i: InningsRow) => i.number === 1)
      const inn2 = match.innings.find((i: InningsRow) => i.number === 2)

      const stats1 = inn1
        ? computeInnings(
            {
              inningsId: inn1.id,
              number: 1,
              battingTeamId: inn1.battingTeamId,
              bowlingTeamId: inn1.bowlingTeamId,
              status: inn1.status,
              currentStrikerId: inn1.currentStrikerId,
              currentNonStrikerId: inn1.currentNonStrikerId,
              currentBowlerId: inn1.currentBowlerId,
            },
            inn1.balls.map(toBallData),
            (inn1.battingTeamId === teamA.id ? teamA.players : teamB.players).map(playerLite),
            (inn1.bowlingTeamId === teamA.id ? teamA.players : teamB.players).map(playerLite),
            match.totalOvers
          )
        : null

      const stats2 = inn2
        ? computeInnings(
            {
              inningsId: inn2.id,
              number: 2,
              battingTeamId: inn2.battingTeamId,
              bowlingTeamId: inn2.bowlingTeamId,
              status: inn2.status,
              currentStrikerId: inn2.currentStrikerId,
              currentNonStrikerId: inn2.currentNonStrikerId,
              currentBowlerId: inn2.currentBowlerId,
            },
            inn2.balls.map(toBallData),
            (inn2.battingTeamId === teamA.id ? teamA.players : teamB.players).map(playerLite),
            (inn2.bowlingTeamId === teamA.id ? teamA.players : teamB.players).map(playerLite),
            match.totalOvers
          )
        : null

      let resultText = match.resultText || 'Match concluded'
      let winnerId: string | null = match.winnerId || null

      if (stats1 && stats2 && inn2) {
        const battingTeam2 = inn2.battingTeamId === teamA.id ? teamA : teamB
        const res = buildResultText(stats1, stats2, battingTeam2.players.length, nameOf)
        resultText = res.text
        winnerId = res.winnerId
      } else if (stats1 && inn1) {
        const batTeam = inn1.battingTeamId === teamA.id ? teamA : teamB
        resultText = `${batTeam.name} scored ${stats1.runs}/${stats1.wickets} in ${Math.floor(stats1.legalBalls / 6)}.${stats1.legalBalls % 6} ov`
      }

      await db.match.update({
        where: { id: matchId },
        data: {
          status: 'COMPLETED',
          resultText,
          winnerId,
          endedAt: match.endedAt || new Date(),
        },
      })
      await verifyMatchAndSyncStats(matchId, {
        type: 'SYSTEM',
        id: 'system',
        name: 'Match Completion Auto-Sync',
      }).catch((err) => console.error('[Stats Auto-Sync Error]', err))
      break
    }
    case 'ABANDON': {
      if (['COMPLETED', 'ABANDONED'].includes(match.status))
        throw new MatchError('Match is already finished')
      await db.match.update({
        where: { id: matchId },
        data: { status: 'ABANDONED', resultText: 'Match abandoned', endedAt: new Date() },
      })
      break
    }
    default:
      throw new MatchError('Unknown action')
  }
  return await syncAndEmit(matchId)
}

/** Re-run the state machine, broadcast real-time updates, and return the fresh payload. */
async function syncAndEmit(matchId: string): Promise<MatchStatePayload> {
  await syncMatchState(matchId)
  const payload = await buildMatchPayload(matchId)
  if (!payload) throw new MatchError('Match not found', 404)

  // Real-time broadcast directly to match room with zero delay
  void emitToRoom(`match:${matchId}`, 'match:update', payload)

  // Background tournament summaries broadcast (non-blocking)
  void (async () => {
    try {
      const summaries = await buildMatchSummaries()
      await emitToRoom('matches', 'matches:update', summaries)
    } catch (err) {
      console.error('[Broadcast matches:update error]', err)
    }
  })()

  return payload
}

// re-export for routes
export { buildMatchPayload, teamLite, maxWicketsFor, isAllOut }
