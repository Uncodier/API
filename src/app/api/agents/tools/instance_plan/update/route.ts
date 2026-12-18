import { updateInstancePlanCore } from './core';
import { servicePlanWrite } from '../service-write';

export async function POST(request: Request) {
  return servicePlanWrite(request, updateInstancePlanCore);
}
