import { AuctionService } from './auction.service';
import { PlayersService } from '../players/players.service';
import { PlayerStatus } from '../players/players.schema';

type FakePlayer = {
  _id: string;
  name: string;
  basePrice: number;
  status: PlayerStatus;
  boughtBy?: string;
};

function setup(statuses: PlayerStatus[] = [PlayerStatus.PENDING]) {
  const players: FakePlayer[] = statuses.map((status, i) => ({
    _id: `p${i}`,
    name: `Player ${i}`,
    basePrice: 10,
    status,
  }));
  const teams = {
    a: { name: 'A', budget: 100, players: [] as string[] },
    b: { name: 'B', budget: 100, players: [] as string[] },
  };
  const state: any = {
    currentPlayerId: null,
    highestBid: 0,
    highestBidTeamId: null,
    timer: 0,
    sellCountdown: 0,
    isRunning: false,
    save: async () => state,
  };

  // Real random pick, on top of an in-memory "collection"
  const playerModel: any = {
    find: ({ status }) => ({
      select: () => ({
        exec: async () => players.filter((p) => p.status === status),
      }),
    }),
  };
  const real = new PlayersService(playerModel);
  const playersService: any = {
    pickRandomForAuction: () => real.pickRandomForAuction(),
    findOne: async (id) => players.find((p) => p._id === id),
    update: async (id, change) =>
      Object.assign(
        players.find((p) => p._id === id),
        change,
      ),
    assignToTeam: async (id, teamId) =>
      Object.assign(
        players.find((p) => p._id === id),
        { status: PlayerStatus.SOLD, boughtBy: teamId },
      ),
  };
  const teamsService: any = {
    findSummary: async (id) => teams[id],
    addPlayerToTeam: async (id, playerId, price) => {
      teams[id].players.push(playerId);
      teams[id].budget -= price;
    },
  };
  const service = new AuctionService(
    { findOne: () => ({ exec: async () => state }) } as any,
    playersService,
    teamsService,
    { get: () => '5' } as any,
  );
  return { service, players, teams, state };
}

const seconds = (n: number) => jest.advanceTimersByTimeAsync(n * 1000);

describe('AuctionService', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  describe('picking players', () => {
    it('can pick every fresh player, roughly equally often', async () => {
      const counts: Record<string, number> = {};
      for (let i = 0; i < 2000; i++) {
        const { service, state } = setup(Array(4).fill(PlayerStatus.PENDING));
        await service.startAuction();
        counts[state.currentPlayerId] =
          (counts[state.currentPlayerId] || 0) + 1;
        service.onModuleDestroy();
      }
      expect(Object.keys(counts)).toHaveLength(4);
      // Expected 500 each; these bounds are more than 7 standard deviations out
      Object.values(counts).forEach((count) => {
        expect(count).toBeGreaterThan(350);
        expect(count).toBeLessThan(650);
      });
    });

    it('brings unsold players back only after all fresh ones', async () => {
      const { service, state, players } = setup([
        PlayerStatus.UNSOLD,
        PlayerStatus.PENDING,
        PlayerStatus.UNSOLD,
        PlayerStatus.PENDING,
      ]);
      const order: string[] = [];
      for (let i = 0; i < 2; i++) {
        await service.startAuction();
        order.push(state.currentPlayerId);
        await service.markUnsold();
      }
      expect(order.sort()).toEqual(['p1', 'p3']);

      await service.startAuction();
      expect(
        players.filter((p) => p.status === PlayerStatus.UNSOLD),
      ).toHaveLength(3);
      service.onModuleDestroy();
    });

    it('reports when nobody is left', async () => {
      const { service } = setup([PlayerStatus.SOLD]);
      await expect(service.startAuction()).rejects.toThrow('No players left');
    });

    it('does not start another player while one is live', async () => {
      const { service } = setup(Array(2).fill(PlayerStatus.PENDING));
      await service.startAuction();
      await expect(service.startAuction()).rejects.toThrow('still live');
      service.onModuleDestroy();
    });
  });

  describe('clock', () => {
    it('starts at 60 and goes to 15 on every bid', async () => {
      const { service, state } = setup();
      await service.startAuction();
      expect(state.timer).toBe(60);
      await seconds(20);
      expect(state.timer).toBe(40);
      await service.placeBid('a', 'p0', 15);
      expect(state.timer).toBe(15);
      await seconds(5);
      expect(state.timer).toBe(10);
      await service.placeBid('b', 'p0', 20);
      expect(state.timer).toBe(15);
      service.onModuleDestroy();
    });

    it('marks the player unsold at zero without bids', async () => {
      const { service, state, players } = setup();
      await service.startAuction();
      await seconds(60);
      expect(state.isRunning).toBe(false);
      expect(players[0].status).toBe(PlayerStatus.UNSOLD);
    });

    it('sells to the highest bidder at zero', async () => {
      const { service, teams, players } = setup();
      await service.startAuction();
      await service.placeBid('a', 'p0', 15);
      await seconds(15);
      expect(players[0].status).toBe(PlayerStatus.SOLD);
      expect(teams.a).toMatchObject({ budget: 85, players: ['p0'] });
    });
  });

  describe('selling', () => {
    it('sells only after three seconds', async () => {
      const { service, state, teams } = setup();
      await service.startAuction();
      await service.placeBid('a', 'p0', 15);
      await service.sellPlayer();
      await seconds(2);
      expect(state.isRunning).toBe(true);
      await seconds(1);
      expect(state.isRunning).toBe(false);
      expect(teams.a.players).toEqual(['p0']);
    });

    it('is cancelled by a bid during the countdown', async () => {
      const { service, state, teams } = setup();
      await service.startAuction();
      await service.placeBid('a', 'p0', 15);
      await service.sellPlayer();
      await seconds(2);
      await service.placeBid('b', 'p0', 20);
      expect(state).toMatchObject({ sellCountdown: 0, timer: 15 });
      await seconds(14);
      expect(state.isRunning).toBe(true);
      await seconds(1);
      expect(teams.a).toMatchObject({ budget: 100, players: [] });
      expect(teams.b).toMatchObject({ budget: 80, players: ['p0'] });
    });

    it('handles a sale and a bid at the same moment, in either order', async () => {
      for (const sellFirst of [true, false]) {
        const { service, state } = setup();
        await service.startAuction();
        await service.placeBid('a', 'p0', 15);
        const sell = () => service.sellPlayer();
        const bid = () => service.placeBid('b', 'p0', 20);
        await Promise.all(sellFirst ? [sell(), bid()] : [bid(), sell()]);
        expect(state.highestBidTeamId).toBe('b');
        expect(state.sellCountdown).toBe(sellFirst ? 0 : 3);
        service.onModuleDestroy();
      }
    });

    it('accepts only one of two equal bids at the same moment', async () => {
      const { service, state } = setup();
      await service.startAuction();
      const results = await Promise.allSettled([
        service.placeBid('a', 'p0', 15),
        service.placeBid('b', 'p0', 15),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
      expect(state.highestBidTeamId).toBe('a');
      service.onModuleDestroy();
    });

    it('rejects selling without bids, unsold with bids, and self-outbidding', async () => {
      const { service } = setup();
      await service.startAuction();
      await expect(service.sellPlayer()).rejects.toThrow('Nobody has bid');
      await service.placeBid('a', 'p0', 15);
      await expect(service.markUnsold()).rejects.toThrow('already has a bid');
      await expect(service.placeBid('a', 'p0', 20)).rejects.toThrow(
        'already the highest bidder',
      );
      service.onModuleDestroy();
    });
  });
});
