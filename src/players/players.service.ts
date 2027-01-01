import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { randomInt } from 'crypto';
import { Player, PlayerDocument, PlayerStatus } from './players.schema';
import { CreatePlayerDto } from './dto/create-player.dto';
import { UpdatePlayerDto } from './dto/update-player.dto';

@Injectable()
export class PlayersService {
  constructor(
    @InjectModel(Player.name) private playerModel: Model<PlayerDocument>,
  ) {}

  async findAll(): Promise<Player[]> {
    return this.playerModel.find().exec();
  }

  async findOne(id: string): Promise<Player> {
    const player = await this.playerModel.findById(id).exec();
    if (!player) {
      throw new NotFoundException(`Player with ID ${id} not found`);
    }
    return player;
  }

  async create(createPlayerDto: CreatePlayerDto): Promise<Player> {
    const newPlayer = new this.playerModel(createPlayerDto);
    return newPlayer.save();
  }

  async update(id: string, updatePlayerDto: UpdatePlayerDto): Promise<Player> {
    const updatedPlayer = await this.playerModel
      .findByIdAndUpdate(id, updatePlayerDto, { new: true })
      .exec();
    if (!updatedPlayer) {
      throw new NotFoundException(`Player with ID ${id} not found`);
    }
    return updatedPlayer;
  }

  async delete(id: string): Promise<void> {
    const result = await this.playerModel.findByIdAndDelete(id).exec();
    if (!result) {
      throw new NotFoundException(`Player with ID ${id} not found`);
    }
  }

  async findByStatus(status: PlayerStatus): Promise<Player[]> {
    return this.playerModel.find({ status }).exec();
  }

  async findByTeam(teamId: string): Promise<Player[]> {
    return this.playerModel.find({ boughtBy: teamId }).exec();
  }

  /**
   * Pick the next player to auction, uniformly at random.
   * Fresh (PENDING) players always come first. UNSOLD players are only
   * picked once there are no fresh players left.
   */
  async pickRandomForAuction(): Promise<string | null> {
    for (const status of [PlayerStatus.PENDING, PlayerStatus.UNSOLD]) {
      const candidates = await this.playerModel
        .find({ status })
        .select('_id')
        .exec();
      if (candidates.length > 0) {
        return candidates[randomInt(candidates.length)]._id.toString();
      }
    }
    return null;
  }

  async assignToTeam(
    playerId: string,
    teamId: string,
    finalPrice: number,
  ): Promise<Player> {
    const player = await this.playerModel
      .findByIdAndUpdate(
        playerId,
        {
          boughtBy: teamId,
          finalPrice,
          status: PlayerStatus.SOLD,
        },
        { new: true },
      )
      .exec();
    if (!player) {
      throw new NotFoundException(`Player with ID ${playerId} not found`);
    }
    return player;
  }

  async resetPlayerStatus(playerId: string): Promise<Player> {
    const player = await this.playerModel
      .findByIdAndUpdate(
        playerId,
        {
          boughtBy: null,
          finalPrice: null,
          status: PlayerStatus.PENDING,
        },
        { new: true },
      )
      .exec();
    if (!player) {
      throw new NotFoundException(`Player with ID ${playerId} not found`);
    }
    return player;
  }

  async resetAllPlayersToPending(): Promise<{ message: string; updatedCount: number }> {
    const result = await this.playerModel
      .updateMany(
        {}, // Update all players
        {
          boughtBy: null,
          finalPrice: null,
          status: PlayerStatus.PENDING,
        }
      )
      .exec();
    
    return {
      message: `Successfully reset ${result.modifiedCount} players to pending status`,
      updatedCount: result.modifiedCount,
    };
  }
}
