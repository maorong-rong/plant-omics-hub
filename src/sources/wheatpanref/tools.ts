import type { ToolDefinition } from '../../core/types.js';
import { bulkDownload } from './bulk-download.js';
import { geneIdConvert } from './gene-id.js';
import { liftover } from './liftover.js';

/**
 * WheatPanRef 的 3 个工具：A 组两个无状态查询 + B 组一个异步下载状态机。
 * 顺序即注册顺序（影响 `/catalog` 中该源工具列表的展示顺序）。
 */
export const tools: ToolDefinition[] = [geneIdConvert, liftover, bulkDownload];
