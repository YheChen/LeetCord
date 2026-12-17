const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { after, before, beforeEach, test } = require('node:test');
const { PrismaClient } = require('@prisma/client');
const { toDateOnly } = require('@leetcord/shared');
const { StatsSyncService } = require('../dist');

const directory = mkdtempSync(join(tmpdir(), 'leetcord-test-'));
const datasourceUrl = `file:${join(directory, 'test.db')}`;
const workerDb = new PrismaClient({ datasourceUrl });
const apiDb = new PrismaClient({ datasourceUrl });
const discordUserId = 'discord-user';
const leetcodeUsername = 'solver';

before(async () => {
  // Create the empty SQLite file before applying the project's migrations.
  await workerDb.$connect();
  execFileSync('pnpm', ['--filter', '@leetcord/database', 'prisma:migrate:deploy'], {
    env: { ...process.env, DATABASE_URL: datasourceUrl },
  });
  await workerDb.userLink.create({
    data: { discordUserId, leetcodeUsername, verified: true },
  });
  await workerDb.dailyProblem.create({
    data: {
      date: toDateOnly(new Date()),
      title: 'Daily',
      slug: 'daily',
      difficulty: 'Easy',
      url: 'https://leetcode.com/problems/daily/',
      fetchedAt: new Date(),
    },
  });
});

beforeEach(async () => {
  await workerDb.dailyCompletion.deleteMany();
});

after(async () => {
  await Promise.all([workerDb.$disconnect(), apiDb.$disconnect()]);
  rmSync(directory, { recursive: true, force: true });
});

test('a late negative result cannot erase a solve or trigger a second feed post', async () => {
  const worker = new StatsSyncService(workerDb, {
    checkDailyCompletionForUsers: async () => new Map([[leetcodeUsername, true]]),
  });
  let first;
  const api = new StatsSyncService(apiDb, {
    checkDailyCompletion: async () => {
      // The worker finds the solve while the /daily lookup is still in flight.
      assert.equal((await worker.refreshDailyCompletionForAllUsers()).length, 1);
      first = await workerDb.dailyCompletion.findFirstOrThrow();
      return false;
    },
  });

  const refresh = await api.refreshDailyCompletionForDiscordUser(discordUserId);
  assert.deepEqual(await worker.refreshDailyCompletionForAllUsers(), []);
  assert.deepEqual(refresh, { status: 'refreshed', completed: true, isNewCompletion: false });
  assert.deepEqual(await workerDb.dailyCompletion.findFirstOrThrow(), first);
});

for (const initialState of ['missing', 'incomplete']) {
  test(`worker and /daily can only announce once with an initially ${initialState} row`, async () => {
    if (initialState === 'incomplete') {
      const api = new StatsSyncService(apiDb, { checkDailyCompletion: async () => false });
      const result = await api.refreshDailyCompletionForDiscordUser(discordUserId);
      assert.deepEqual(result, { status: 'refreshed', completed: false, isNewCompletion: false });
    }

    // Let both lookups reach LeetCode before either one reports the solve.
    let firstLookup;
    const waitForBoth = () =>
      new Promise((resolve) => {
        if (firstLookup) {
          firstLookup();
          resolve();
        } else {
          firstLookup = resolve;
        }
      });
    const worker = new StatsSyncService(workerDb, {
      checkDailyCompletionForUsers: async () => {
        await waitForBoth();
        return new Map([[leetcodeUsername, true]]);
      },
    });
    const api = new StatsSyncService(apiDb, {
      checkDailyCompletion: async () => {
        await waitForBoth();
        return true;
      },
    });

    const [feed, refresh] = await Promise.all([
      worker.refreshDailyCompletionForAllUsers(),
      api.refreshDailyCompletionForDiscordUser(discordUserId),
    ]);
    assert.equal(refresh.completed, true);
    assert.equal(feed.length + Number(refresh.isNewCompletion), 1);
    const first = await workerDb.dailyCompletion.findFirstOrThrow();
    assert.equal(first.completed, true);
    assert.equal(first.source, feed.length ? 'worker' : 'api');
    const repeat = await api.refreshDailyCompletionForDiscordUser(discordUserId);
    assert.equal(repeat.isNewCompletion, false);
    assert.deepEqual(await apiDb.dailyCompletion.findFirstOrThrow(), first);
  });
}
