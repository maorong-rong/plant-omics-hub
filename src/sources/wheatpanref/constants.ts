/**
 * WheatPanRef v1.3 大文件的固定文件表。
 *
 * 值来自 2026-11-17 站点实测（docs/wheatpanref-probe-2026-11-17/README.md §4.1）：
 * 字节数、MD5、ETag、Last-Modified 都是站点页面/响应头原值。**写死为常量，不在运行时猜**；
 * 远端变了就报 `version_changed`，要求人工确认后再改这张表，而不是静默按新文件下载。
 */

export type RemoteFileKey = 'gff3' | 'wheatpanref_fasta' | 'csnp_fasta';

export interface RemoteFile {
  readonly key: RemoteFileKey;
  readonly label: string;
  readonly fileName: string;
  readonly url: string;
  readonly bytes: number;
  readonly md5: string;
  /** 站点返回的 ETag 原值（含双引号），用于版本锁与续传前核对。 */
  readonly etag: string;
  readonly lastModified: string;
}

const BASE = 'https://wheat.cau.edu.cn/WheatPanRef/v1.3';

export const REMOTE_FILES: readonly RemoteFile[] = [
  {
    key: 'gff3',
    label: 'GFF3 注释（38.6 MB，默认）',
    fileName: 'WheatPanRef_v1.3.gff3.tar.gz',
    url: `${BASE}/WheatPanRef_v1.3.gff3.tar.gz`,
    bytes: 38_642_532,
    md5: 'c2cf7343ed80136f018c0f9b0af66ec7',
    etag: '"6adaf988-24da364"',
    lastModified: 'Fri, 23 Oct 2026 06:07:04 GMT',
  },
  {
    key: 'wheatpanref_fasta',
    label: 'WheatPanRef 泛参考 FASTA（5.47 GB）',
    fileName: 'WheatPanRef_v1.3.fa.tar.gz',
    url: `${BASE}/WheatPanRef_v1.3.fa.tar.gz`,
    bytes: 5_468_557_560,
    md5: '53f237128a6317e0f7e70967e050249a',
    etag: '"6ad0a5cf-145f390f8"',
    lastModified: 'Thu, 15 Oct 2026 10:07:11 GMT',
  },
  {
    key: 'csnp_fasta',
    label: 'CS-NP 参考 FASTA（4.30 GB）',
    fileName: 'CS-NP_v1.3.fa.tar.gz',
    url: `${BASE}/CS-NP_v1.3.fa.tar.gz`,
    bytes: 4_304_157_140,
    md5: 'bfccb0bbab42d56ab3071d0b69eb00c7',
    etag: '"6ad09f08-1008c39d4"',
    lastModified: 'Thu, 15 Oct 2026 09:38:16 GMT',
  },
];

export const FILE_KEYS: readonly RemoteFileKey[] = REMOTE_FILES.map((file) => file.key);

export function remoteFile(key: string): RemoteFile | undefined {
  return REMOTE_FILES.find((file) => file.key === key);
}

export const VERSION_DIR = 'v1.3';
