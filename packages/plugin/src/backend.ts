import type { SpindleAPI } from 'lumiverse-spindle-types';
import { createDaggerBackend } from './backend-runtime';

declare const spindle: SpindleAPI;

createDaggerBackend(spindle);
