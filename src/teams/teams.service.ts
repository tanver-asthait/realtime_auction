import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Team, TeamDocument } from './teams.schema';
import { CreateTeamDto } from './dto/create-team.dto';
import { UpdateTeamDto } from './dto/update-team.dto';

@Injectable()
export class TeamsService {
  constructor(@InjectModel(Team.name) private teamModel: Model<TeamDocument>) {}

  async findAll(): Promise<Team[]> {
    return this.teamModel.find().populate('players').exec();
  }

  async findOne(id: string): Promise<Team> {
    const team = await this.teamModel.findById(id).populate('players').exec();
    if (!team) {
      throw new NotFoundException(`Team with ID ${id} not found`);
    }
    return team;
  }

  /** Team without its squad: player photos make the full document very large */
  async findSummary(id: string): Promise<Team> {
    const team = await this.teamModel
      .findById(id)
      .select('name budget')
      .exec();
    if (!team) {
      throw new NotFoundException(`Team with ID ${id} not found`);
    }
    return team;
  }

  async create(createTeamDto: CreateTeamDto): Promise<Team> {
    const newTeam = new this.teamModel({
      ...createTeamDto,
      budget: createTeamDto.budget || 100,
    });
    return newTeam.save();
  }

  async update(id: string, updateTeamDto: UpdateTeamDto): Promise<Team> {
    const updatedTeam = await this.teamModel
      .findByIdAndUpdate(id, updateTeamDto, { new: true })
      .populate('players')
      .exec();
    if (!updatedTeam) {
      throw new NotFoundException(`Team with ID ${id} not found`);
    }
    return updatedTeam;
  }

  async delete(id: string): Promise<void> {
    const result = await this.teamModel.findByIdAndDelete(id).exec();
    if (!result) {
      throw new NotFoundException(`Team with ID ${id} not found`);
    }
  }

  async addPlayerToTeam(
    teamId: string,
    playerId: string,
    playerPrice: number,
  ): Promise<Team> {
    const team = await this.teamModel.findById(teamId).exec();
    if (!team) {
      throw new NotFoundException(`Team with ID ${teamId} not found`);
    }

    // Already added: a retried sale must not charge the team twice
    if (team.players.includes(playerId)) {
      return team;
    }

    if (team.budget < playerPrice) {
      throw new BadRequestException(
        `Insufficient budget. Team has ${team.budget}, but player costs ${playerPrice}`,
      );
    }

    team.players.push(playerId);
    team.budget -= playerPrice;
    return team.save();
  }

  async removePlayerFromTeam(
    teamId: string,
    playerId: string,
    refundAmount: number,
  ): Promise<Team> {
    const team = await this.teamModel.findById(teamId).exec();
    if (!team) {
      throw new NotFoundException(`Team with ID ${teamId} not found`);
    }

    team.players = team.players.filter((id) => id !== playerId);
    team.budget += refundAmount;
    return team.save();
  }

  /**
   * Empty every squad and refund what each team paid for its players.
   * Must run before the players' own sale details are cleared.
   */
  async resetAllSquads(): Promise<void> {
    const teams = await this.teamModel
      .find()
      .populate('players', 'finalPrice boughtBy')
      .exec();

    for (const team of teams) {
      const squad = team.players as unknown as {
        finalPrice: number | null;
        boughtBy: string | null;
      }[];
      const refund = squad
        .filter((player) => player?.boughtBy === team._id.toString())
        .reduce((sum, player) => sum + (player.finalPrice || 0), 0);

      await this.teamModel
        .updateOne(
          { _id: team._id },
          { $inc: { budget: refund }, $set: { players: [] } },
        )
        .exec();
    }
  }

  async updateBudget(teamId: string, amount: number): Promise<Team> {
    const team = await this.teamModel
      .findByIdAndUpdate(teamId, { $inc: { budget: amount } }, { new: true })
      .exec();
    if (!team) {
      throw new NotFoundException(`Team with ID ${teamId} not found`);
    }
    return team;
  }

  async getTeamPlayers(teamId: string): Promise<any> {
    const team = await this.teamModel
      .findById(teamId)
      .populate('players')
      .exec();
    if (!team) {
      throw new NotFoundException(`Team with ID ${teamId} not found`);
    }
    return team.players;
  }
}
