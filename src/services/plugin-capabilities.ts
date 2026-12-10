import type { PluginPermission } from '../types';

export const capabilityNames: Record<string, string> = {
  'context.text': '本次文本内容', 'context.image': '选择的图片', 'context.files.selected': '选择的文件',
  'context.paths.selected': '选择文件或目录并获取路径',
  storage: '插件独立存储', 'clipboard.readText': '读取剪贴板文本', 'clipboard.writeText': '写入剪贴板文本',
  'clipboard.readImage': '读取剪贴板图片', 'clipboard.writeImage': '写入剪贴板图片',
  'ui.notify': '显示通知', 'ui.resize': '调整插件窗口', 'shell.openUrl': '打开网页',
  'ui.dialog': '显示宿主对话框', 'context.files.save': '选择保存位置并写入文件',
  'notifications.system': '发送系统通知',
  'network.request': '网络请求', 'network.private': '本机与内网连接', 'credentials.use': '使用保存的凭据',
  'fs.read': '读取文件', 'fs.write': '创建及修改文件', 'fs.delete': '删除文件', 'fs.watch': '监视文件变化',
  'fs.network': '访问网络共享', 'process.execute': '执行本机程序',
  'node.runtime': 'Node 本机运行时',
};

export function declaredCapabilities(plugin: { permissions?: PluginPermission[]; capabilities?: PluginPermission[] }): PluginPermission[] {
  return [...new Map([...(plugin.permissions ?? []), ...(plugin.capabilities ?? [])].map(item => [item.id, item])).values()];
}
