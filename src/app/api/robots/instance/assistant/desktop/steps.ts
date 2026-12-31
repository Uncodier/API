'use step';
import { getWorkflowMetadata } from 'workflow';
import { getRun } from 'workflow/api';
import { publish, readReceipt } from './store';
import type { DesktopSession } from './protocol';
import type { Proposal } from './tools';

export async function publishDesktop(session:DesktopSession, action:string, turn:string, proposal:Proposal, token:string) {
  'use step';
  return publish(session,action,turn,getWorkflowMetadata().workflowRunId,proposal,token);
}
publishDesktop.maxRetries = 0;

export async function collectDesktop(action:string,revision:number,operation:string) {
  'use step';
  const receipt = await readReceipt(action,revision,operation);
  // This sequential workflow has one deadline sleep and cannot begin another
  // model step until we return. Never wake a run from a duplicate HTTP receipt.
  if (receipt) await getRun(getWorkflowMetadata().workflowRunId).wakeUp();
  return receipt;
}
collectDesktop.maxRetries = 0;