import { getRedisClient } from '@/lib/utils/redis-client';

export async function renewPlanLock(planId: string, token: string) {
  try {
    const result = await getRedisClient().eval("if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('EXPIRE',KEYS[1],900) end return 0", 1, `workflow_lock:plan:${planId}`, token);
    return Number(result) === 1;
  } catch { return false; }
}
