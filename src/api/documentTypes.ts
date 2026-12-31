// Document management: folders and files tied to the company, a project or a job, with version history and share
// links. Shared by the web app (src/api/documents.ts) and the Node API (server/src/services/documents.ts).

export type DocVisibility = 'everyone' | 'office';

/** Where a folder or document lives. Both empty means company-wide; a job always carries its project too. */
export interface DocScope { projectId?: string | null; jobId?: string | null }

export interface DocFolder {
  id: string;
  name: string;
  parentId: string | null;
  projectId: string | null;
  jobId: string | null;
  createdBy: string;
  createdAt: string;
}

export interface DocVersion {
  version: number;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  note: string;
  uploadedBy: string;
  uploadedAt: string;
}

export interface DocShare {
  id: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  openCount: number;
  lastOpenedAt: string | null;
  /** Only returned right after the link is created. */
  url?: string;
}

/** A document as it appears in a folder listing: its newest version's file details. */
export interface DocItem {
  id: string;
  name: string;
  folderId: string | null;
  projectId: string | null;
  jobId: string | null;
  visibility: DocVisibility;
  currentVersion: number;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

export interface DocDetail extends DocItem {
  versions: DocVersion[];
  /** Office roles only; empty for field roles. */
  shares: DocShare[];
}

export interface DocListing {
  folders: DocFolder[];
  documents: DocItem[];
  /** Breadcrumb from the scope's top level down to the open folder (empty at the top). */
  path: DocFolder[];
}

export interface DocUploadInput extends DocScope {
  file: Blob;
  fileName: string;
  name?: string;
  folderId?: string | null;
  note?: string;
  visibility?: DocVisibility;
}

export interface DocPatch { name?: string; folderId?: string | null; visibility?: DocVisibility }

export const DOC_SHARE_DAYS = [1, 7, 30] as const;
export const DOC_NAME_MAX = 200;
export const FOLDER_NAME_MAX = 120;

/** File types kept as-is; anything else is stored and served as a plain download. */
export const DOC_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', tif: 'image/tiff', tiff: 'image/tiff',
  txt: 'text/plain', csv: 'text/csv',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip', dwg: 'application/acad', dxf: 'application/dxf',
};

/** The content type a file is stored with: known by extension, otherwise a generic download. */
export function docContentType(fileName: string, claimed?: string): string {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  const byExt = DOC_TYPES[ext];
  if (byExt) return byExt;
  const known = Object.values(DOC_TYPES);
  return claimed && known.includes(claimed) ? claimed : 'application/octet-stream';
}

/** PDFs and images open in the browser; everything else downloads. */
export const docOpensInline = (contentType: string) => contentType === 'application/pdf' || (contentType.startsWith('image/') && contentType !== 'image/tiff' && contentType !== 'image/heic');

/** Name shown for an upload when none is typed: the file name without its extension. */
export const docDefaultName = (fileName: string) => fileName.replace(/\.[^./\\]+$/, '').trim().slice(0, DOC_NAME_MAX) || 'Untitled';

export function fmtBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
