import { capturePlanTurnCursor, hasFreshPlanTurn } from '../plan-turn-progress';

const assistant = { role:'assistant', content:'Observed.' };
const call = { role:'assistant', tool_calls:[{ id:'one', function:{ name:'read',arguments:'{}' } }] };
const receipt = { role:'tool', tool_call_id:'one', name:'read',content:'result' };
it('requires a new assistant response, not previous messages, host reminders or tool replies alone', () => {
  const before = [{ role:'system',content:'old' },assistant];
  const cursor = capturePlanTurnCursor(before);
  for (const tail of [[], [{role:'user',content:'continue'}], [receipt], [{role:'assistant',content:'  '}], [call],
    [call, {...receipt, tool_call_id:'unmatched'}], [call,{...receipt,name:'write'}]]) {
    expect(hasFreshPlanTurn(cursor,[{ role:'system',content:'new' },assistant,...tail])).toBe(false);
  }
  expect(hasFreshPlanTurn(cursor,[...before,{...assistant}])).toBe(true);
  expect(hasFreshPlanTurn(cursor,[...before,call,receipt,{role:'user',content:'tool screenshot'}])).toBe(true);
  const seen = capturePlanTurnCursor([...before,call,receipt]);
  expect(hasFreshPlanTurn(seen,[...before,call,receipt,call,receipt])).toBe(false);
});

it('does not mistake mutation of the input history for a new accepted turn', () => {
  const before = [{...assistant}];
  const cursor = capturePlanTurnCursor(before);
  before[0].content = 'replaced';
  expect(hasFreshPlanTurn(cursor,before)).toBe(false);
  expect(hasFreshPlanTurn(cursor,[...before,assistant])).toBe(false);
});