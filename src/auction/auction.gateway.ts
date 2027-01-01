import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { AuctionService } from './auction.service';

interface BidPayload {
  playerId: string;
  teamId: string;
  bidAmount: number;
}

interface StartAuctionPayload {
  playerId?: string;
}

interface NextPlayerPayload {
  playerId?: string;
}

interface SellPlayerPayload {
  playerId?: string;
}

interface ReactionPayload {
  emoji: string;
  senderName?: string;
}

@WebSocketGateway({
  cors: {
    origin: [
      'http://localhost:4200', // Angular dev server
      'http://localhost:3000', // Alternative frontend
      process.env.FRONTEND_URL,
    ].filter(Boolean),
    credentials: true,
    methods: ['GET', 'POST'],
  },
})
export class AuctionGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private logger: Logger = new Logger('AuctionGateway');

  constructor(private readonly auctionService: AuctionService) {}

  afterInit(server: Server) {
    this.logger.log('WebSocket Gateway Initialized');
    // Set gateway reference in service for broadcasting
    this.auctionService.setGateway(this);
  }

  handleConnection(client: Socket) {
    this.logger.log(`Client connected: ${client.id}`);
    // Send current auction state to newly connected client
    this.sendCurrentStateToClient(client);
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  // ==================== CLIENT EVENTS ====================

  /**
   * Handle bid event from teams
   * Payload: { playerId, teamId, bidAmount }
   */
  @SubscribeMessage('bid')
  async handleBid(
    @MessageBody() payload: BidPayload,
    @ConnectedSocket() client: Socket,
  ) {
    this.logger.log(
      `Bid received from client ${client.id}: ${JSON.stringify(payload)}`,
    );

    try {
      // Validate payload
      if (!payload.playerId || !payload.teamId || !payload.bidAmount) {
        throw new Error(
          'Missing required fields: playerId, teamId, or bidAmount',
        );
      }

      // Place bid through service using playerId from payload
      await this.auctionService.placeBid(
        payload.teamId,
        payload.playerId,
        payload.bidAmount,
      );

      return {
        event: 'bidAcknowledged',
        data: {
          success: true,
          playerId: payload.playerId,
          teamId: payload.teamId,
          bidAmount: payload.bidAmount,
        },
      };
    } catch (error) {
      this.logger.error(`Error handling bid: ${error.message}`);
      return {
        event: 'auctionError',
        data: { message: error.message, code: 'bid' },
      };
    }
  }

  /**
   * Handle emoji reactions from any client
   * Payload: { emoji, senderName }
   */
  @SubscribeMessage('sendReaction')
  handleReaction(
    @MessageBody() payload: ReactionPayload,
    @ConnectedSocket() client: Socket,
  ) {
    this.logger.log(`Reaction received: ${JSON.stringify(payload)}`);
    const id = Math.random().toString(36).substring(2, 9);
    this.server.emit('reaction', {
      ...payload,
      id,
      timestamp: new Date().toISOString(),
    });
  }

  // ==================== ADMIN EVENTS ====================

  /**
   * Admin event: Start the auction
   * Payload: { playerId? } - a random player is picked if not provided
   */
  @SubscribeMessage('startAuction')
  async handleStartAuction(
    @MessageBody() payload: StartAuctionPayload,
    @ConnectedSocket() client: Socket,
  ) {
    return this.runAdminAction(client, 'startAuction', async () => {
      await this.auctionService.startAuction(payload?.playerId);
    });
  }

  /**
   * Admin event: Move to next player (only when no player is live)
   * Payload: { playerId? } - a random player is picked if not provided
   */
  @SubscribeMessage('nextPlayer')
  async handleNextPlayer(
    @MessageBody() payload: NextPlayerPayload,
    @ConnectedSocket() client: Socket,
  ) {
    return this.runAdminAction(client, 'nextPlayer', async () => {
      await this.auctionService.startAuction(payload?.playerId);
    });
  }

  /**
   * Admin event: Start the "going, going, gone" countdown for the current
   * player. The sale goes through when it ends, unless somebody bids.
   * Payload: { playerId? } - defaults to the current player
   */
  @SubscribeMessage('sellPlayer')
  async handleSellPlayer(
    @MessageBody() payload: SellPlayerPayload,
    @ConnectedSocket() client: Socket,
  ) {
    return this.runAdminAction(client, 'sellPlayer', async () => {
      await this.auctionService.sellPlayer(payload?.playerId);
    });
  }

  /**
   * Admin event: Mark the current player as unsold (only without bids)
   * Payload: { playerId? } - defaults to the current player
   */
  @SubscribeMessage('unsoldPlayer')
  async handleUnsoldPlayer(
    @MessageBody() payload: SellPlayerPayload,
    @ConnectedSocket() client: Socket,
  ) {
    return this.runAdminAction(client, 'unsoldPlayer', async () => {
      await this.auctionService.markUnsold(payload?.playerId);
    });
  }

  /**
   * Handle request for current auction state
   */
  @SubscribeMessage('requestState')
  async handleRequestState(
    @MessageBody() payload: any,
    @ConnectedSocket() client: Socket,
  ) {
    this.logger.log(`State request from client: ${client.id}`);

    try {
      await this.sendCurrentStateToClient(client);
      
      return {
        event: 'stateRequested',
        data: {
          success: true,
        },
      };
    } catch (error) {
      this.logger.error(`Error sending state to client: ${error.message}`);
      return {
        event: 'stateRequestError',
        data: {
          success: false,
          error: error.message,
        },
      };
    }
  }

  // ==================== BROADCAST METHODS ====================

  /**
   * Broadcast auction state update to all connected clients
   */
  broadcastStateUpdate(stateData: any) {
    this.logger.log('Broadcasting state update');
    this.server.emit('stateUpdate', stateData);
  }

  /**
   * Broadcast timer update to all connected clients
   */
  broadcastTimerUpdate(timerData: {
    timer: number;
    sellCountdown: number;
    isRunning: boolean;
  }) {
    this.server.emit('timerUpdate', timerData);
  }

  /**
   * Broadcast auction started event
   */
  broadcastAuctionStarted(auctionData: any) {
    this.logger.log('Broadcasting auction started');
    this.server.emit('auctionStarted', auctionData);
  }

  /**
   * Broadcast new bid placed event
   */
  broadcastBidPlaced(bidData: any) {
    this.logger.log('Broadcasting bid placed');
    this.server.emit('bidPlaced', bidData);
  }

  /**
   * Broadcast player sold event
   */
  broadcastPlayerSold(soldData: any) {
    this.logger.log('Broadcasting player sold');
    this.server.emit('playerSold', soldData);
  }

  /**
   * Broadcast auction ended event
   */
  broadcastAuctionEnded(endData: any) {
    this.logger.log('Broadcasting auction ended');
    this.server.emit('auctionEnded', endData);
  }

  /**
   * Broadcast that all sales were cleared, so clients reload teams and players
   */
  broadcastAuctionReset() {
    this.server.emit('auctionReset', {});
  }

  // ==================== HELPER METHODS ====================

  /**
   * Run an admin action. Errors only go to the admin who triggered it.
   */
  private async runAdminAction(
    client: Socket,
    name: string,
    action: () => Promise<void>,
  ) {
    this.logger.log(`Admin action: ${name}`);
    try {
      await action();
      return { event: 'adminActionDone', data: { action: name } };
    } catch (error) {
      this.logger.error(`Error in ${name}: ${error.message}`);
      return {
        event: 'auctionError',
        data: { message: error.message, code: name },
      };
    }
  }

  /**
   * Send current auction state to a specific client
   */
  private async sendCurrentStateToClient(client: Socket) {
    try {
      const currentState = await this.auctionService.getFormattedAuctionState();
      client.emit('stateUpdate', currentState);
      this.logger.log(`Sent current state to client ${client.id}`);
    } catch (error) {
      this.logger.error(`Error sending state to client: ${error.message}`);
    }
  }

  /**
   * Get connected clients count
   */
  getConnectedClientsCount(): number {
    return this.server.sockets.sockets.size;
  }
}
