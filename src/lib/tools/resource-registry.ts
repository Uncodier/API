import { canvasResource } from '../canvas/assistant/resource';
import type { ResourceRegistration } from './resource-binding';

// Only one destination may offer unpinned discovery in the current private view.
export const resources:readonly ResourceRegistration[]=[canvasResource];
