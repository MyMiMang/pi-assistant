export function packStep(text, tools) {
 const activated = tools.some(t => (typeof t === 'string' ? t : t.name).endsWith('browser_fixture'));
 if (!activated) return ['activate_tools', {packs:['browser']}];
 if (!text.includes('设备测试原文') || !text.includes('助理浏览器：先读页面结构')) throw new Error('activation handoff lost original input or guide');
 return ['browser_fixture', {}];
}
