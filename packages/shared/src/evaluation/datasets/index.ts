// Embedded benchmark datasets (spec §22). Add new datasets here to ship with the app.
import type { EmbeddedDataset } from '../datasets.ts';
import { marketlensAgentV1Dataset } from './marketlens-agent-v1.ts';
import { marketlensAgentV1ZhDataset } from './marketlens-agent-v1-zh.ts';
import { deepResearchGoldV1Dataset } from './deep-research-gold-v1.ts';

export const embeddedDatasets: EmbeddedDataset[] = [
  {
    id: 'marketlens-agent-v1',
    version: '1.0.0',
    load: () => marketlensAgentV1Dataset,
  },
  {
    id: 'marketlens-agent-v1-zh',
    version: '1.0.0',
    load: () => marketlensAgentV1ZhDataset,
  },
  {
    id: 'deep-research-gold-v1',
    version: '1.0.0',
    load: () => deepResearchGoldV1Dataset,
  },
];
