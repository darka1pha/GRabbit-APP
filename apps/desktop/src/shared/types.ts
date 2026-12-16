/**
 * Types shared by the main process, the preload bridge and the renderer.
 * Sourced directly from the monorepo's @grabbit/types package, with
 * desktop-only IPC/type extensions layered locally.
 */
export * from '@grabbit/types';
import {
  IPC as BASE_IPC,
  type GrabbitApi as BaseGrabbitApi,
  type ToolInfo as BaseToolInfo,
  type UpdateStatusInfo,
} from '@grabbit/types';

export interface ToolInfo extends BaseToolInfo {
  rpcRunning?: boolean;
}

export type CookieCaptureSite = 'youtube' | 'instagram' | 'twitter' | 'spotify';
export type ToolInstallTarget = 'yt-dlp' | 'ffmpeg' | 'aria2';

export interface GrabbitApi extends Omit<BaseGrabbitApi, 'tools' | 'updater' | 'pill' | 'media'> {
  media: BaseGrabbitApi['media'] & {
    captureCookies(site: CookieCaptureSite): Promise<{ cookiesFile: string; count: number }>;
    clearBuiltInCookies(): Promise<void>;
  };
  tools: {
    info(): Promise<ToolInfo>;
    updateYtDlp(): Promise<string>;
    install(tool: ToolInstallTarget): Promise<string>;
  };
  updater: BaseGrabbitApi['updater'] & {
    getStatus(): Promise<UpdateStatusInfo>;
  };
  pill: BaseGrabbitApi['pill'] & {
    show(): Promise<void>;
  };
}

export const IPC = {
  ...BASE_IPC,
  mediaCaptureCookies: 'media:captureCookies',
  mediaClearBuiltInCookies: 'media:clearBuiltInCookies',
  toolsInstall: 'tools:install',
  updaterGetStatus: 'updater:get-status',
  pillShow: 'pill:show',
} as const;
