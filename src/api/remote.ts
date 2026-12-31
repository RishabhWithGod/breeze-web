// The server-backed API for the web app: the shared client in remoteApi.ts over the browser's fetch.
import type { Api } from './index';
import { request } from './http';
import { buildRemoteApi } from './remoteApi';

export const createRemoteApi = (): Api => buildRemoteApi(request);
