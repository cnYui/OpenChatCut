import { secret, text, type SettingsVendorPage } from './settingsFields';

export const GOOGLE_DRIVE_PAGE: SettingsVendorPage = {
  key: 'storage/google-drive',
  vendor: 'gemini',
  title: 'Google Drive',
  fields: [
    text('GOOGLE_DRIVE_CLIENT_ID', '桌面应用 OAuth 客户端 ID', '…apps.googleusercontent.com'),
    secret('GOOGLE_DRIVE_CLIENT_SECRET', '桌面应用 OAuth 客户端密钥'),
    text('GOOGLE_DRIVE_MEDIA_FOLDER', '素材文件夹链接', 'https://drive.google.com/drive/folders/…'),
    text('AGENT_IMPORT_ROOTS', '允许 AI 读取的本机素材目录（可选）', '多个绝对目录用逗号分隔', '已导入当前工程的素材也可按素材 ID 交给 AI 上传。'),
  ],
};

export const MAITIAN_PAGE: SettingsVendorPage = {
  key: 'publish/maitian',
  vendor: 'localdisk',
  title: '麦田',
  note: '同一台电脑运行麦田。接入令牌与麦田的 web.openChatCutToken 一致。',
  fields: [text('MAITIAN_PORT', '本机麦田端口', '8787'), secret('MAITIAN_OPENCHATCUT_TOKEN', '接入令牌')],
};
