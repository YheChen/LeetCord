import { LeetCodeDailyProblem, LeetCodeProfileStats } from '@leetcord/shared';

export interface LeetCodeClient {
  getProfile(username: string): Promise<LeetCodeProfileStats>;
  getDailyProblem(): Promise<LeetCodeDailyProblem>;
  checkVerificationCode(username: string, code: string): Promise<boolean>;
  /**
   * `dailyDate` is the UTC day the daily problem belongs to. It is required because a
   * slug match alone is not evidence of a completion today: the user may have solved
   * that same problem weeks ago.
   */
  checkDailyCompletion(username: string, dailySlug: string, dailyDate: Date): Promise<boolean>;
  /**
   * Same check for many users in as few HTTP requests as possible. Returns a result for
   * every username passed in; users whose lookup failed are reported as not completed.
   */
  checkDailyCompletionForUsers(
    usernames: string[],
    dailySlug: string,
    dailyDate: Date
  ): Promise<Map<string, boolean>>;
  getRecentStats(username: string): Promise<LeetCodeProfileStats>;
}

