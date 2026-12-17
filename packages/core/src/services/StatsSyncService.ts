import {
  createLogger,
  startOfWeekUtc,
  toDateOnly,
  WeeklyLeaderboardEntry,
  WeeklyLeaderboardSnapshotPayload,
} from '@leetcord/shared';
import { DailyProblem, PrismaClient, UserLink } from '@prisma/client';

import { LeetCodeService } from './LeetCodeService';

const logger = createLogger({ name: 'core-stats-sync-service' });

export interface NewDailyCompletion {
  userLinkId: string;
  discordUserId: string;
  leetcodeUsername: string;
}

export interface DailyCompletionRefreshResult {
  status: 'refreshed' | 'not-linked' | 'daily-not-cached';
  completed: boolean | null;
  isNewCompletion: boolean;
}

export interface DailyProblemCacheResult {
  status: 'cached' | 'already-cached';
}

export class StatsSyncService {
  private refreshTodayDailyProblemInFlight: Promise<void> | null = null;

  constructor(
    private readonly db: PrismaClient,
    private readonly leetCodeService: LeetCodeService,
  ) {}

  async refreshUserStatsForAllLinkedUsers(): Promise<void> {
    const links = await this.db.userLink.findMany({
      where: { verified: true },
    });

    for (const link of links) {
      try {
        const stats = await this.leetCodeService.getRecentStats(link.leetcodeUsername);
        await this.db.userStatsSnapshot.create({
          data: {
            userLinkId: link.id,
            totalSolved: stats.totalSolved,
            easySolved: stats.easySolved,
            mediumSolved: stats.mediumSolved,
            hardSolved: stats.hardSolved,
            streakCount: stats.streakCount ?? undefined,
            contestRating: stats.contestRating ?? undefined,
            lastSubmissionAt: stats.lastSubmissionAt ?? undefined,
            fetchedAt: stats.fetchedAt,
          },
        });
      } catch (error) {
        logger.warn(
          {
            err: error instanceof Error ? error.message : error,
            discordUserId: link.discordUserId,
          },
          'Failed to refresh user stats',
        );
      }
    }
  }

  async refreshTodayDailyProblem(): Promise<void> {
    const daily = await this.leetCodeService.getDailyProblem();
    const date = toDateOnly(daily.date);

    await this.db.dailyProblem.upsert({
      where: { date },
      update: {
        title: daily.title,
        slug: daily.slug,
        difficulty: daily.difficulty,
        url: daily.url,
        fetchedAt: daily.fetchedAt,
      },
      create: {
        date,
        title: daily.title,
        slug: daily.slug,
        difficulty: daily.difficulty,
        url: daily.url,
        fetchedAt: daily.fetchedAt,
      },
    });
  }

  async ensureTodayDailyProblemCached(): Promise<DailyProblemCacheResult> {
    const today = toDateOnly(new Date());
    const existing = await this.db.dailyProblem.findUnique({
      where: { date: today },
    });

    if (existing) {
      return {
        status: 'already-cached',
      };
    }

    await this.refreshTodayDailyProblemDeduped();

    return {
      status: 'cached',
    };
  }

  async refreshDailyCompletionForAllUsers(): Promise<NewDailyCompletion[]> {
    const newlyCompleted: NewDailyCompletion[] = [];
    const today = toDateOnly(new Date());
    const daily = await this.db.dailyProblem.findUnique({
      where: { date: today },
    });

    if (!daily) {
      return newlyCompleted;
    }

    const links = await this.db.userLink.findMany({
      where: { verified: true },
    });

    // Users already recorded as complete cannot become newly complete again today, and
    // re-checking them every 10 minutes until midnight was the bulk of the traffic.
    const completedRows = await this.db.dailyCompletion.findMany({
      where: { dailyProblemId: daily.id, completed: true },
      select: { userLinkId: true },
    });
    const alreadyCompleted = new Set(completedRows.map((row) => row.userLinkId));
    const pending = links.filter((link) => !alreadyCompleted.has(link.id));

    if (pending.length === 0) {
      return newlyCompleted;
    }

    // One request per ~25 users instead of one per user.
    const completionByUsername = await this.leetCodeService.checkDailyCompletionForUsers(
      pending.map((link) => link.leetcodeUsername),
      daily.slug,
      daily.date,
    );

    for (const link of pending) {
      try {
        const completed = completionByUsername.get(link.leetcodeUsername) ?? false;
        const { isNewCompletion } = await this.persistDailyCompletion(
          link,
          daily,
          completed,
          'worker',
        );

        if (isNewCompletion) {
          newlyCompleted.push({
            userLinkId: link.id,
            discordUserId: link.discordUserId,
            leetcodeUsername: link.leetcodeUsername,
          });
        }
      } catch (error) {
        logger.warn(
          {
            err: error instanceof Error ? error.message : error,
            discordUserId: link.discordUserId,
          },
          'Failed to refresh daily completion',
        );
      }
    }

    logger.debug(
      { total: links.length, polled: pending.length, skipped: alreadyCompleted.size },
      'Refreshed daily completions',
    );

    return newlyCompleted;
  }

  async refreshDailyCompletionForDiscordUser(
    discordUserId: string,
  ): Promise<DailyCompletionRefreshResult> {
    const today = toDateOnly(new Date());
    const [daily, link] = await Promise.all([
      this.db.dailyProblem.findUnique({
        where: { date: today },
      }),
      this.db.userLink.findUnique({
        where: { discordUserId },
      }),
    ]);

    if (!daily) {
      return {
        status: 'daily-not-cached',
        completed: null,
        isNewCompletion: false,
      };
    }

    if (!link?.verified) {
      return {
        status: 'not-linked',
        completed: null,
        isNewCompletion: false,
      };
    }

    const { completed, isNewCompletion } = await this.refreshDailyCompletionForLink(
      link,
      daily,
      'api',
    );

    return {
      status: 'refreshed',
      completed,
      isNewCompletion,
    };
  }

  async computeWeeklyLeaderboardSnapshotForGuild(guildId: string): Promise<void> {
    const weekStart = startOfWeekUtc(new Date());
    const guildMemberLinks = await this.db.guildMemberLink.findMany({
      where: {
        guildId,
        userLink: {
          verified: true,
        },
      },
      include: {
        userLink: true,
      },
    });

    const entries: WeeklyLeaderboardEntry[] = [];

    for (const memberLink of guildMemberLinks) {
      const link = memberLink.userLink;
      const [baselineSnapshot, latestSnapshot] = await Promise.all([
        this.db.userStatsSnapshot.findFirst({
          where: {
            userLinkId: link.id,
            fetchedAt: {
              lte: weekStart,
            },
          },
          orderBy: { fetchedAt: 'desc' },
        }),
        this.db.userStatsSnapshot.findFirst({
          where: { userLinkId: link.id },
          orderBy: { fetchedAt: 'desc' },
        }),
      ]);

      if (!latestSnapshot) {
        continue;
      }

      const baselineTotalSolved = baselineSnapshot?.totalSolved ?? 0;
      const solvedDelta = Math.max(0, latestSnapshot.totalSolved - baselineTotalSolved);

      entries.push({
        discordUserId: link.discordUserId,
        leetcodeUsername: link.leetcodeUsername,
        solvedDelta,
        baselineTotalSolved,
        latestTotalSolved: latestSnapshot.totalSolved,
      });
    }

    entries.sort((a, b) => {
      if (b.solvedDelta !== a.solvedDelta) {
        return b.solvedDelta - a.solvedDelta;
      }
      return b.latestTotalSolved - a.latestTotalSolved;
    });

    const payload: WeeklyLeaderboardSnapshotPayload = {
      guildId,
      weekStart: weekStart.toISOString(),
      generatedAt: new Date().toISOString(),
      entries,
    };

    // Replace this guild's snapshot for the current week rather than appending one.
    // This job runs hourly, so appending would add ~168 rows per guild per week.
    await this.db.$transaction([
      this.db.weeklyLeaderboardSnapshot.deleteMany({ where: { guildId, weekStart } }),
      this.db.weeklyLeaderboardSnapshot.create({
        data: {
          guildId,
          weekStart,
          payloadJson: JSON.stringify(payload),
        },
      }),
    ]);
  }

  private async refreshDailyCompletionForLink(
    link: UserLink,
    daily: DailyProblem,
    source: string,
  ): Promise<{ completed: boolean; isNewCompletion: boolean }> {
    const completed = await this.leetCodeService.checkDailyCompletion(
      link.leetcodeUsername,
      daily.slug,
      daily.date,
    );

    return this.persistDailyCompletion(link, daily, completed, source);
  }

  private async persistDailyCompletion(
    link: UserLink,
    daily: DailyProblem,
    completed: boolean,
    source: string,
  ): Promise<{ completed: boolean; isNewCompletion: boolean }> {
    const key = { userLinkId: link.id, dailyProblemId: daily.id };
    const detectedAt = new Date();

    // A stale poll or failed lookup must never undo a confirmed solve.
    const existing = await this.db.dailyCompletion.upsert({
      where: { userLinkId_dailyProblemId: key },
      create: { ...key, completed: false, detectedAt, source },
      update: {},
      select: { completed: true },
    });

    if (!completed || existing.completed) {
      return { completed: existing.completed, isNewCompletion: false };
    }

    // The worker and /daily can race. Only the writer that flips false to true announces.
    const { count } = await this.db.dailyCompletion.updateMany({
      where: { ...key, completed: false },
      data: { completed: true, detectedAt, source },
    });

    return { completed: true, isNewCompletion: count === 1 };
  }

  private async refreshTodayDailyProblemDeduped(): Promise<void> {
    if (!this.refreshTodayDailyProblemInFlight) {
      this.refreshTodayDailyProblemInFlight = this.refreshTodayDailyProblem().finally(() => {
        this.refreshTodayDailyProblemInFlight = null;
      });
    }

    await this.refreshTodayDailyProblemInFlight;
  }
}
