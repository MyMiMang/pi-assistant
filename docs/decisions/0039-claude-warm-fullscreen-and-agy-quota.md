# 0039 暖纸极简双模式、全屏双栏设置与反重力实时额度
- 日期：2026-11-30
- 状态：有效
- 2026-12-11 补充：Antigravity 内部额度查询部分由 [0042](0042-antigravity-official-acp.md) 取代，迁移后的官方 ACP 入口显示「官方未提供额度查询」；外观与全屏设置决定不变。
- 决定：默认外观升级为「暖纸」日夜双模式与两栏大留白画布（右工作区默认收起，旧主题与 AI 自定义主题保留）；「设置」全面改为全屏左右两栏工作台并将「模型与渠道」收在左侧设置栏；新增隔离的 Antigravity 多账号只读额度查询（套餐、分组余量与重置时间）。
- 原因：原居中设置小弹窗容易挤压裁切配置项，多栏视觉偏噪；用户需要在不触碰本机独立 Antigravity 登录的前提下查看各账号剩余额度。
- 不做什么：不另起左导轨常驻三栏、不修改用户系统独立 Antigravity 登录、不在无操作时后台高频轮询额度。
- 影响：apps/web 主题与 `SettingsShell.tsx`/`modal-stack.ts`/`AgyQuotaPanel.tsx`，packages/server `agy-quota.ts` 与 `/api/agy-rt-import/quota*`。
