import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ConfigService } from '@nestjs/config';
import { AuctionState, AuctionStateDocument } from './auction-state.schema';
import { PlayersService } from '../players/players.service';
import { TeamsService } from '../teams/teams.service';
import { PlayerStatus } from '../players/players.schema';

/** Clock when a player comes up */
export const START_SECONDS = 60;
/** Clock after every bid */
export const BID_SECONDS = 15;
/** Time everybody has to bid after the auctioneer presses "Sell" */
export const SELL_COUNTDOWN_SECONDS = 3;

@Injectable()
export class AuctionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AuctionService.name);
  private ticker: NodeJS.Timeout | null = null;
  private gateway: any = null; // Will be set by gateway
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    @InjectModel(AuctionState.name)
    private auctionStateModel: Model<AuctionStateDocument>,
    private playersService: PlayersService,
    private teamsService: TeamsService,
    private configService: ConfigService,
  ) {}

  /** Resume the clock if the server restarted while a player was live */
  async onModuleInit() {
    const state = await this.getAuctionStatus();
    if (state.isRunning) {
      this.startTicker();
    }
  }

  onModuleDestroy() {
    this.stopTicker();
  }

  setGateway(gateway: any) {
    this.gateway = gateway;
  }

  getBidIncrement(): number {
    return parseInt(this.configService.get<string>('BID_INCREMENT', '1'));
  }

  // ==================== ACTIONS ====================
  // Everything that changes the auction goes through runExclusive, so a bid,
  // a sale and a clock tick can never overlap: whichever arrives first wins.

  /**
   * Put a player up for auction. Without a playerId, a random one is picked:
   * fresh players first, unsold players once no fresh ones are left.
   */
  startAuction(playerId?: string): Promise<AuctionStateDocument> {
    return this.runExclusive(async () => {
      const state = await this.getAuctionStatus();
      if (state.isRunning) {
        throw new BadRequestException(
          'A player is still live. Sell them or mark them unsold first',
        );
      }

      const id = playerId || (await this.playersService.pickRandomForAuction());
      if (!id) {
        throw new BadRequestException('No players left to auction');
      }

      const player = await this.playersService.findOne(id);
      if (
        player.status !== PlayerStatus.PENDING &&
        player.status !== PlayerStatus.UNSOLD
      ) {
        throw new BadRequestException('Player is not available for auction');
      }

      await this.playersService.update(id, { status: PlayerStatus.AUCTIONING });

      state.currentPlayerId = id;
      state.highestBid = player.basePrice || 1;
      state.highestBidTeamId = null;
      state.timer = START_SECONDS;
      state.sellCountdown = 0;
      state.isRunning = true;
      await state.save();
      this.startTicker();

      this.gateway?.broadcastAuctionStarted({
        playerId: id,
        playerName: player.name,
        basePrice: state.highestBid,
        timer: state.timer,
      });
      await this.broadcastState();
      return state;
    });
  }

  /**
   * Place a bid. Sets the clock to BID_SECONDS and cancels a pending sale.
   */
  placeBid(
    teamId: string,
    playerId: string,
    bidAmount: number,
  ): Promise<AuctionStateDocument> {
    return this.runExclusive(async () => {
      const state = await this.getLiveState(playerId);

      if (state.highestBidTeamId === teamId) {
        throw new BadRequestException('You are already the highest bidder');
      }

      if (!Number.isFinite(bidAmount) || bidAmount <= state.highestBid) {
        throw new BadRequestException(
          `Bid must be higher than the current bid of ${state.highestBid}`,
        );
      }

      const increment = this.getBidIncrement();
      if ((bidAmount - state.highestBid) % increment !== 0) {
        throw new BadRequestException(
          `Bids must go up in steps of ${increment}. Minimum bid: ${
            state.highestBid + increment
          }`,
        );
      }

      const team = await this.teamsService.findSummary(teamId);
      if (team.budget < bidAmount) {
        throw new BadRequestException(
          `Insufficient budget. Team has ${team.budget}, needs ${bidAmount}`,
        );
      }

      state.highestBid = bidAmount;
      state.highestBidTeamId = teamId;
      state.timer = BID_SECONDS;
      state.sellCountdown = 0;
      await state.save();
      this.startTicker();

      this.gateway?.broadcastBidPlaced({
        teamId,
        teamName: team.name,
        bidAmount,
        playerId,
        timestamp: new Date().toISOString(),
      });
      await this.broadcastState();
      return state;
    });
  }

  /**
   * Start the sell countdown. The clock pauses, and the sale goes through
   * when the countdown ends unless somebody bids in the meantime.
   */
  sellPlayer(playerId?: string): Promise<AuctionStateDocument> {
    return this.runExclusive(async () => {
      const state = await this.getLiveState(playerId);

      if (!state.highestBidTeamId) {
        throw new BadRequestException(
          'Nobody has bid yet. Mark the player unsold instead',
        );
      }
      if (state.sellCountdown > 0) {
        throw new BadRequestException('This player is already being sold');
      }

      state.sellCountdown = SELL_COUNTDOWN_SECONDS;
      await state.save();
      this.startTicker();
      await this.broadcastState();
      return state;
    });
  }

  /** Mark the current player as unsold. Only possible without any bids. */
  markUnsold(playerId?: string): Promise<any> {
    return this.runExclusive(async () => {
      const state = await this.getLiveState(playerId);
      if (state.highestBidTeamId) {
        throw new BadRequestException(
          'This player already has a bid and can no longer go unsold',
        );
      }
      return this.finish(state);
    });
  }

  /** Stop the auction, refund all teams and make every player fresh again */
  resetAuction(): Promise<{ message: string; updatedCount: number }> {
    return this.runExclusive(async () => {
      this.stopTicker();
      await this.auctionStateModel.deleteMany({}).exec();
      await this.teamsService.resetAllSquads();
      const result = await this.playersService.resetAllPlayersToPending();

      this.gateway?.broadcastAuctionReset();
      await this.broadcastState();
      return result;
    });
  }

  // ==================== STATE ====================

  async getAuctionStatus(): Promise<AuctionStateDocument> {
    const state = await this.auctionStateModel.findOne().exec();
    return state || this.auctionStateModel.create({});
  }

  /** State as sent to clients */
  async getFormattedAuctionState(): Promise<any> {
    const state = await this.getAuctionStatus();
    const [currentPlayer, highestBidTeam] = await Promise.all([
      state.currentPlayerId
        ? this.playersService.findOne(state.currentPlayerId)
        : null,
      state.highestBidTeamId
        ? this.teamsService.findSummary(state.highestBidTeamId)
        : null,
    ]);

    return {
      currentPlayer,
      highestBid: state.highestBid,
      highestBidTeam,
      highestBidTeamId: state.highestBidTeamId,
      timer: state.timer,
      sellCountdown: state.sellCountdown,
      isRunning: state.isRunning,
    };
  }

  // ==================== INTERNALS ====================

  private runExclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async getLiveState(playerId?: string): Promise<AuctionStateDocument> {
    const state = await this.getAuctionStatus();
    if (!state.isRunning || !state.currentPlayerId) {
      throw new BadRequestException('No active auction');
    }
    if (playerId && state.currentPlayerId !== playerId) {
      throw new BadRequestException('This player is not currently in auction');
    }
    return state;
  }

  private async broadcastState() {
    if (this.gateway) {
      this.gateway.broadcastStateUpdate(await this.getFormattedAuctionState());
    }
  }

  /** (Re)start the one-second ticker, so the next tick is a full second away */
  private startTicker() {
    this.stopTicker();
    const ticker = setInterval(() => {
      this.runExclusive(async () => {
        // A tick that was queued behind a bid or sale is out of date
        if (this.ticker === ticker) {
          await this.tick();
        }
      }).catch((error) =>
        // Keep ticking: a short database problem must not freeze the auction
        this.logger.error(`Timer error: ${error.message}`),
      );
    }, 1000);
    this.ticker = ticker;
  }

  private stopTicker() {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  private async tick() {
    const state = await this.getAuctionStatus();
    if (!state.isRunning) {
      this.stopTicker();
      return;
    }

    const field = state.sellCountdown > 0 ? 'sellCountdown' : 'timer';
    state[field] = Math.max(0, state[field] - 1);

    if (state[field] === 0) {
      await this.finish(state);
      return;
    }

    await state.save();
    this.gateway?.broadcastTimerUpdate({
      timer: state.timer,
      sellCountdown: state.sellCountdown,
      isRunning: true,
    });
  }

  /**
   * End the current player's auction: sold to the highest bidder, or unsold
   * if there were no bids.
   */
  private async finish(state: AuctionStateDocument): Promise<any> {
    const playerId = state.currentPlayerId;
    const teamId = state.highestBidTeamId;
    const player = await this.playersService.findOne(playerId);
    let teamName: string | null = null;

    if (teamId) {
      teamName = (await this.teamsService.findSummary(teamId)).name;
      await this.teamsService.addPlayerToTeam(
        teamId,
        playerId,
        state.highestBid,
      );
      await this.playersService.assignToTeam(
        playerId,
        teamId,
        state.highestBid,
      );
    } else {
      await this.playersService.update(playerId, {
        status: PlayerStatus.UNSOLD,
      });
    }

    const result = {
      playerId,
      playerName: player.name,
      sold: !!teamId,
      teamId: teamId || null,
      teamName,
      finalPrice: teamId ? state.highestBid : 0,
      timestamp: new Date().toISOString(),
    };

    state.currentPlayerId = null;
    state.highestBid = 0;
    state.highestBidTeamId = null;
    state.timer = 0;
    state.sellCountdown = 0;
    state.isRunning = false;
    await state.save();
    this.stopTicker();

    this.gateway?.broadcastPlayerSold(result);
    this.gateway?.broadcastAuctionEnded(result);
    await this.broadcastState();
    return result;
  }
}
