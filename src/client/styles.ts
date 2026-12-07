/**
 * 本插件的样式表：一个 <style> 节点，全部规则在下面。
 *
 * 原则：框架的样式就是我们的样式。这里只做两件事——引用主题语义别名，以及
 * **照抄主机自己的几何**。凡是主机已经定过外观的控件，都不重新发明。
 *
 * 通用约定（与宿主 docs/web-styling.md 一致）：
 * - 颜色只用 `--dsw-alias-*`，不写字面色值。
 * - 抬升面用 `border: 0` 加 `box-shadow: var(--dsw-elevation-panel)`。
 * - 圆角走 `--dsw-radius-*`；全圆角必须配 `corner-shape: round`。
 * - 不写 `outline: none`；焦点环由主题的 focus.css 提供。
 *
 * 插槽组件渲染在宿主给的位置上，插件拿不到属于自己的根节点，因此也无法用
 * 根类名限定作用域——`znac-` 前缀必须全局唯一，这是它存在的唯一理由。
 *
 * @module dsh-plugin-zn-agent-client/client/styles
 */

import { NAMESPACE } from './constants.ts'

const CSS = `
/* ---- 侧栏底部动作 ---- */

/* 侧栏底部行：展开态是 42px 高的整宽行，收起态换成 36x36 居中的方钮，
   和侧栏里其它 rail 控件同尺寸。 */
.znac-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  height: 42px;
  padding: 0 10px 0 8px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 14px;
  line-height: 22px;
  text-align: left;
  cursor: pointer;
}
.znac-foot:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-foot:disabled { opacity: 0.4; cursor: default; }
.znac-foot-rail {
  flex: none;
  justify-content: center;
  gap: 0;
  width: 36px;
  height: 36px;
  padding: 0;
}
.znac-foot-label {
  overflow: hidden;
  white-space: nowrap;
}
.znac-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-label-tertiary);
}
.znac-dot[data-on='true'] { background: var(--dsw-alias-state-success-primary); }

/* ---- 帧级浮层（shell.overlay）----
   左下角锚定的小弹框（不是全屏遮罩）：border: 0 + elevation-panel 抬升。
   只有浮层自己占一小块；不铺满屏幕，不影响宿主其它区域。 */
.znac-overlay-launcher {
  position: fixed;
  left: 12px;
  bottom: 56px;
  z-index: 30;
}
.znac-launcher {
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-sizing: border-box;
  width: min(320px, calc(100vw - 32px));
  max-height: min(420px, calc(100vh - 120px));
  padding: 12px 14px;
  border: 0;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  box-shadow: var(--dsw-elevation-panel);
  /* 头部固定、只有列表区滚动（overflow:auto 在卡片上会让标题跟着滚出去）。 */
  overflow: hidden;
}
.znac-launcher-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.znac-overlay-headbtns {
  display: flex;
  align-items: center;
  gap: 6px;
}
.znac-launcher-setnote {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.znac-overlay-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.znac-overlay-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.znac-overlay-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 999px;
  corner-shape: round;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 16px;
  line-height: 20px;
  cursor: pointer;
}
.znac-overlay-close:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}

/* ---- agent picker 卡片内容 ---- */
.znac-launcher-title {
  font-weight: 500;
  font-size: 13px;
  line-height: 20px;
}
.znac-launcher-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.znac-launcher-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-md);
}
.znac-launcher-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-launcher-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.znac-launcher-name {
  font-size: 13px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}
.znac-launcher-cmd {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, monospace;
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.znac-launcher-status {
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
}
.znac-launcher-actions {
  display: flex;
  flex: none;
  gap: 6px;
}
.znac-launcher-copy {
  flex: none;
  padding: 4px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.znac-launcher-copy:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-launcher-empty {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.znac-launcher-hint {
  margin: 0;
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}

/* ---- Plugins 页配置表单 ---- */
.znac-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.znac-sec {
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}
.znac-sec-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  cursor: pointer;
  list-style: none;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.znac-sec-head::-webkit-details-marker { display: none; }
.znac-sec-chev {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 20px;
}
.znac-sec[open] .znac-sec-chev { transform: rotate(90deg); }
.znac-sec-title { flex: 1; }
.znac-sec-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 4px 12px 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l4);
}
.znac-form-title {
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.znac-summary {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.znac-note {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.znac-invalid {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}
.znac-field { display: flex; flex-direction: column; gap: 6px; }
.znac-field-inline {
  flex-direction: row;
  align-items: flex-start;
  gap: 8px;
}
.znac-field-label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.znac-field-hint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.znac-badge {
  font-style: normal;
  font-size: 12px;
  line-height: 16px;
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-tertiary);
}
.znac-form input[type='text'],
.znac-form input[type='number'],
.znac-form select.znac-select,
.znac-form textarea.znac-textarea {
  box-sizing: border-box;
  width: 100%;
  padding: 5px 8px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
}
.znac-form textarea.znac-textarea {
  resize: vertical;
  min-height: 60px;
}
.znac-agent {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 8px 10px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
}
.znac-agent-title {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  padding: 0 4px;
}
.znac-agent-grid {
  display: grid;
  grid-template-columns: 120px 1fr;
  gap: 6px 10px;
  align-items: center;
}
.znac-sublabel {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.znac-agent-remove,
.znac-agent-add {
  align-self: flex-start;
  padding: 4px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.znac-agent-remove:hover,
.znac-agent-add:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.znac-form-actions button {
  padding: 5px 14px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
}
.znac-form-actions button:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-form-actions button[type='submit'] {
  border-color: transparent;
  background: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-label-primary);
}

/* ---- 侧栏底栏：主启动钮 + "..." 钮 ---- */
.znac-foot-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-label-tertiary);
}
.znac-foot-dot[data-on='true'] { background: var(--dsw-alias-state-success-primary); }
.znac-foot-failed { color: var(--dsw-alias-state-error-primary); }
.znac-foot-dots {
  flex: none;
  width: 36px;
  justify-content: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 14px;
  line-height: 22px;
  letter-spacing: 2px;
}

/* ---- 主会话区 CLI Agent 视图 ---- */
/* CLI Agent 视图激活时隐藏会话自带的消息输入框（composer seat）：
   视图根节点带 data-znacp-cli-view，视图只在自身 tab 激活时挂载，
   因此纯 CSS :has() 即可随 tab 切换即时生效/恢复，无需状态同步。
   会话结构：scrollBody[data-conversation-scroll] > (views… + seat[data-composer-seat])。 */
[data-conversation-scroll]:has([data-znacp-cli-view]) > [data-composer-seat] {
  display: none !important;
}

/* 宿主的对话宽度拖拽条（ConversationRoot.module.css 的 .widthHandle，
   data-side=left|right，cursor:col-resize，绝对定位在对话 body 两侧）：
   类名被 CSS modules 哈希不可引用，但 data-side 属性稳定。CLI 视图占满
   可视带时拖拽条无意义还压在终端左右边缘 —— html:has 联动隐藏，切回
   对话视图自动恢复。 */
html:has([data-znacp-cli-view]) [data-side='left'],
html:has([data-znacp-cli-view]) [data-side='right'] {
  display: none !important;
}

.znac-view {
  display: flex;
  flex-direction: column;
  gap: 8px;
  /* 宿主在 active 阶段把 viewArea 放开为 flex:1 0 auto + min-height:auto
     （不约束高度），height:100% 解析不到边界 → xterm 自撑高度溢出滚动区。
     宿主在滚动容器上发布的 --dsh-conversation-viewport-height 是可视带的
     真实高度（ConversationContent.tsx 用 ResizeObserver 实时更新），官方
     约定的视图尺寸来源。旧宿主无此变量时回退 100%。 */
  height: var(--dsh-conversation-viewport-height, 100%);
  flex: none;
  min-height: 0;
  padding: 8px;
  box-sizing: border-box;
  overflow: hidden;
}
.znac-view-empty {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.znac-view-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.znac-view-chip {
  padding: 3px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.znac-view-chip:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-view-chip[data-active='true'] {
  background: var(--dsw-alias-state-business-primary);
  border-color: transparent;
  color: var(--dsw-alias-label-primary);
}
.znac-view-external {
  margin-left: auto;
  padding: 3px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.znac-view-external:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-view-external[data-state='opened'] { color: var(--dsw-alias-state-success-primary); }
.znac-view-external[data-state='failed'] { color: var(--dsw-alias-state-error-primary); }
.znac-view-external:disabled { cursor: default; opacity: 0.6; }
.znac-view-term {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
}
.znac-view-backend {
  position: absolute;
  top: 8px;
  right: 10px;
  z-index: 6;
  pointer-events: none;
  padding: 0 5px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 16px;
  opacity: 0.8;
}
.znac-view-backend[data-backend='herdr'],
.znac-view-backend[data-backend='rex'] { color: var(--dsw-alias-state-success-primary); }
.znac-agent-term {
  flex: 1;
  min-height: 0;
  padding: 6px;
  box-sizing: border-box;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  cursor: text;
  user-select: none;
}
/* FitAddon 以 xterm 元素的父节点量高：这层若 height:auto（默认），父高=
   xterm 当前渲染高，fit 永远量不到容器真实高度 → 行数卡在初始值（半屏）。 */
.znac-agent-term-screen {
  height: 100%;
  overflow: hidden;
}
.znac-view-restart {
  margin-left: auto;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-sm);
  padding: 2px 10px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
}
.znac-view-restart:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-view-exited {
  flex: 1;
  min-height: 0;
  flex-direction: column;
  gap: 12px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
}
.znac-view-exited p { color: var(--dsw-alias-state-error-primary); }
.znac-view-exited .znac-view-restart { margin-left: 0; padding: 6px 18px; }

/* 方案C 会话区：控件条（新会话/继续最近/历史▾）+ 终端。 */
.znac-view-sesarea {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.znac-view-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l4);
}
.znac-view-sesbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 0;
}
.znac-view-spacer { flex: 1; }
.znac-view-sesid {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.znac-view-sescwd {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.znac-view-toast {
  position: absolute;
  right: 12px;
  bottom: 12px;
  z-index: 14;
  background: var(--dsw-alias-bg-layer-1);
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-sm);
  padding: 5px 12px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}
.znac-view-sbtn {
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-sm);
  padding: 3px 10px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
  white-space: nowrap;
}
.znac-view-sbtn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-view-sbtn[data-kind='primary'] { border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-state-business-primary); }
.znac-view-sbtn:disabled { cursor: default; opacity: 0.6; }
.znac-view-sbtn[data-active='true'] { border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-state-business-primary); }
.znac-view-histwrap { position: relative; }
.znac-view-hist {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  /* Popover API 生效时（浏览器把节点渲染进顶层）改用固定定位坐标，
   * 并覆盖 UA 的居中默认样式；不支持时保持上面的 absolute 回落。 */

  z-index: 12;
  min-width: 320px;
  max-width: 480px;
  max-height: 280px;
  overflow: auto;
  background: var(--dsw-alias-bg-layer-1);
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  padding: 4px;
}
.znac-view-hist[popover] {
  position: fixed;
  inset: auto;
  margin: 0;
  display: block;
  width: 320px;
}
.znac-view-idle {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  padding: 16px;
  min-height: 0;
}

.znac-view-idle p {
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 1.5;
  text-align: center;
}

.znac-view-switching {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
  justify-content: center;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 1.5;
  z-index: 3;
}
.znac-view-spin {
  width: 18px;
  height: 18px;
  /* 转圈是功能指示环，不是面板描边——用 longhand 免开 hairline 约束。 */
  border-width: 2px;
  border-style: solid;
  border-color: var(--dsw-alias-border-l4);
  border-top-color: var(--dsw-alias-interactive-bg-hover);
  border-radius: 50%;
  corner-shape: round;
  animation: znac-spin 0.8s linear infinite;
}
@keyframes znac-spin { to { transform: rotate(360deg); } }
.znac-view-hist-empty {
  padding: 8px 10px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 1.5;
}
.znac-view-hist-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  padding: 6px 8px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
}
.znac-view-hist-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-view-hist-summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.znac-view-hist-meta { color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.znac-view-hist-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.znac-view-seslabel {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* xterm.js 的必要骨架规则（内联自 @xterm/xterm 的 xterm.css——bundle 不加载
   外部 css 文件），配色交给容器上的主题 token。 */
.znac-agent-term {
  position: relative;
  height: 100%;
}
.znac-agent-term .xterm { position: relative; height: 100%; }
.znac-agent-term .xterm-helpers { position: absolute; top: 0; z-index: 5; }
.znac-agent-term .xterm-helper-textarea {
  position: absolute;
  opacity: 0;
  left: -9999em;
  top: 0;
  width: 0;
  height: 0;
  z-index: -5;
  white-space: nowrap;
  overflow: hidden;
  resize: none;
}
.znac-agent-term .composition-view {
  position: absolute;
  z-index: 1;
  display: none;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
}
.znac-agent-term .composition-view.active { display: block; }
.znac-agent-term .xterm-viewport {
  position: absolute;
  inset: 0;
  overflow-y: scroll;
  cursor: default;
  background-color: var(--dsw-alias-bg-base);
}
.znac-agent-term .xterm-screen { position: relative; }
.znac-agent-term .xterm-screen canvas { position: absolute; left: 0; top: 0; }
.znac-agent-term .xterm-char-measure-element {
  position: absolute;
  top: 0;
  left: -9999em;
  line-height: normal;
  visibility: hidden;
}
/* agent 下拉 + 运行状态圆点 */
.znac-view-agentwrap { position: relative; display: inline-flex; }
.znac-view-agentbtn {
  display: inline-flex; align-items: center; gap: 6px;
  flex: none; white-space: nowrap;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  padding: 4px 10px;
  font-size: 12px; line-height: 1.3; font-weight: 500;
  cursor: pointer;
}
.znac-view-agentbtn:hover { border-color: var(--dsw-alias-border-l4); }
.znac-view-caret { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 1.3; }
.znac-view-dot {
  width: 7px; height: 7px; border-radius: 999px; flex: none;
  corner-shape: round;
  background: var(--dsw-alias-state-error-primary);
}
.znac-view-dot[data-state='running'] { background: var(--dsw-alias-state-success-primary); }
.znac-view-agentmenu {
  position: absolute; top: calc(100% + 4px); left: 0; z-index: 40;
  min-width: 200px; max-height: 320px; overflow-y: auto;
  background: var(--dsw-alias-bg-layer-2);
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  padding: 4px;
}
.znac-view-agentitem {
  display: flex; align-items: center; gap: 8px; width: 100%;
  border: 0; background: transparent; text-align: left;
  color: var(--dsw-alias-label-primary);
  padding: 6px 10px; border-radius: 7px;
  font-size: 12px; line-height: 1.3; cursor: pointer;
}
.znac-view-agentitem:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-view-agentitem[data-active='true'] { background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary); }
.znac-view-agentname { flex: 1; }

/* 链接悬停提示：建在 xterm 元素内并带 xterm-hover（内核约定：鼠标事件不会穿透去点别的链接）。 */
.znac-agent-term .znac-term-tip {
  position: absolute;
  z-index: 6;
  display: none;
  max-width: 48ch;
  padding: 2px 6px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
  user-select: text;
}
/* 终端右键菜单（原生菜单被 agent-stream 拦掉）。 */
.znac-term-menu {
  position: absolute;
  z-index: 60;
  min-width: 132px;
  padding: 4px;
  background: var(--dsw-alias-bg-layer-2);
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  user-select: text;
}
.znac-term-menu-item {
  display: block;
  width: 100%;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  padding: 6px 10px;
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
}
.znac-term-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znac-term-menu-item:disabled { cursor: default; opacity: 0.5; }

/* ---- 工作区看板（main 面板） ---- */
.znb-root { display: flex; flex-direction: column; height: 100%; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.znb-head { display: flex; align-items: center; gap: 12px; padding: 14px 18px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
.znb-head-text { min-width: 0; }
.znb-title { margin: 0; font-size: 16px; font-weight: 500; line-height: 22px; }
.znb-sub { margin: 2px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.znb-search { width: 220px; padding: 5px 10px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 6px; }
.znb-search:focus { border-color: var(--dsw-alias-state-business-primary); }
.znb-main { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; }
.znb-tabs { display: flex; align-items: center; gap: 4px; padding: 8px 14px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
.znb-tab { padding: 6px 12px; font-size: 13px; line-height: 20px; background: transparent; border: none; border-bottom: 2px solid transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.znb-tab-on { font-weight: 500; color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsw-alias-state-business-primary); }
.znb-list { flex: 1; overflow-y: auto; padding: 8px 14px; }
.znb-empty { margin: 24px 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); text-align: center; }
.znb-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 6px; cursor: pointer; }
.znb-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znb-dot { width: 8px; height: 8px; flex: none; border-radius: 50%; corner-shape: round; background: var(--dsw-alias-border-l4); }
.znb-dot-running { background: var(--dsw-alias-state-business-primary); }
.znb-dot-confirm { background: var(--dsw-alias-state-error-primary); }
.znb-dot-done { background: var(--dsw-alias-state-success-primary); }
.znb-row-title { flex: 1; min-width: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.znb-badge { flex: none; padding: 1px 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 4px; }
.znb-row-time { flex: none; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.znb-row-act { flex: none; padding: 3px 10px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); background: transparent; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 5px; cursor: pointer; opacity: 0; }
.znb-row:hover .znb-row-act { opacity: 1; }
.znb-row-act:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
.znb-open { flex: none; padding: 3px 10px; font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-state-business-primary); background: transparent; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 5px; cursor: pointer; }
.znb-open:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znb-row-on { background: var(--dsw-alias-bg-layer-2); }
.znb-row-on:hover { background: var(--dsw-alias-bg-layer-2); }
.znb-toast { position: fixed; right: 18px; bottom: 18px; padding: 8px 14px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 8px; }

/* 看板 v2：筛选行 / CLI 表格 / 详情 / 配置编辑 / 占位 */
.znb-listwrap { display: flex; flex-direction: column; width: 46%; flex: none; min-height: 0; overflow: hidden; border-right: 0.5px solid var(--dsw-alias-border-l1); }
.znb-filters { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
.znb-select { padding: 4px 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 6px; }
.znb-cliwrap { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.znb-clisplit { display: flex; flex: 1; min-height: 0; }
.znb-clitable { display: flex; flex-direction: column; width: 46%; flex: none; min-width: 0; overflow-y: auto; padding: 8px 10px; border-right: 0.5px solid var(--dsw-alias-border-l1); }
.znb-clihrow { display: flex; gap: 10px; padding: 2px 8px 6px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
.znb-clih { flex: 1; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.znb-clih:last-child { flex: none; width: 110px; }
.znb-clirow { display: flex; align-items: center; gap: 10px; padding: 7px 8px; text-align: left; background: transparent; border: none; border-radius: 6px; cursor: pointer; }
.znb-clirow:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znb-clirow-on { background: var(--dsw-alias-bg-layer-2); }
.znb-clirow-summary { flex: 1; min-width: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.znb-clirow-time { flex: none; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.znb-clidetail { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; overflow: hidden; }
.znb-detail-bar { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
.znb-detail-id { font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.znb-detail-count { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.znb-copybtn { margin-left: auto; padding: 4px 10px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 5px; cursor: pointer; }
.znb-copybtn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znb-msgs { flex: 1; overflow-y: auto; padding: 10px 14px; }
.znb-msg { padding: 8px 10px; border-radius: 8px; }
.znb-msg-user { background: var(--dsw-alias-bg-layer-2); }
.znb-msg-assistant { background: transparent; border-left: 2px solid var(--dsw-alias-state-business-primary); }
.znb-msg-role { display: block; margin-bottom: 2px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.znb-msg-text { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); white-space: pre-wrap; word-break: break-word; }
.znb-msg-md { min-width: 0; overflow-wrap: break-word; color: var(--dsw-alias-label-primary); }
.znb-msg-md table { max-width: 100%; display: block; overflow-x: auto; }
.znb-config { display: flex; flex-direction: column; flex: 1; min-height: 0; padding: 10px 14px; }
.znb-config-bar { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.znb-config-path { flex: 1; min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.znb-seg { display: flex; align-items: center; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 6px; overflow: hidden; }
.znb-seg-btn { border: none; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; padding: 2px 10px; cursor: pointer; }
.znb-seg-btn + .znb-seg-btn { border-left: 0.5px solid var(--dsw-alias-border-l1); }
.znb-seg-btn:hover { color: var(--dsw-alias-label-primary); }
.znb-seg-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
.znb-seg-on { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-weight: 500; }
.znb-config-preview { flex: 1; min-height: 0; overflow-y: auto; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 12px 14px; background: var(--dsw-alias-bg-layer-1); }
.znb-editor { flex: 1; min-height: 0; padding: 10px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 6px; resize: none; }
.znb-editor:focus { border-color: var(--dsw-alias-state-business-primary); }
.znb-wip { display: flex; flex: 1; align-items: center; justify-content: center; }
.znb-wip p { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
/* CLI 视图工具条：粘贴恢复命令输入框 */
.znac-view-resumein { flex: 1 1 160px; width: auto; min-width: 140px; max-width: 220px; padding: 4px 9px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 6px; }
.znac-view-resumein:focus { border-color: var(--dsw-alias-state-business-primary); }
/* ---- Handoff DSH 预览弹层：遮罩 + 卡片 + 文档 ---- */
.znac-ho-backdrop { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; background: var(--dsw-alias-bg-mask-1); }
.znac-ho-card { display: flex; flex-direction: column; box-sizing: border-box; width: min(640px, calc(100vw - 48px)); max-height: 80vh; padding: 12px 14px; border: 0; border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-prominent); }
.znac-ho-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.znac-ho-title { font-size: 14px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.znac-ho-meta { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.znac-ho-close { margin-left: auto; padding: 2px 8px; border: 0; border-radius: 6px; background: transparent; font-size: 14px; line-height: 20px; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.znac-ho-close:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.znac-ho-note { margin: 8px 0; font-size: 13px; line-height: 19px; color: var(--dsw-alias-label-secondary); }
.znac-ho-doc { flex: 1; min-height: 0; margin: 0; padding: 10px 12px; overflow: auto; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); font-size: 12px; line-height: 19px; white-space: pre-wrap; word-break: break-word; color: var(--dsw-alias-label-primary); }
.znac-ho-actions { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
/* 看板内嵌会话预览：原生 conversation.content 只读嵌入（隐藏 composer，纯浏览） */
.znb-chat-embed { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
.znb-chat-embed > :first-child { flex: 1; min-height: 0; }
.znb-chat-embed [data-composer-seat] { display: none !important; }
`

/** 注入本插件的样式节点；返回清理函数，插件停用时移除样式。 */
export function injectStyles(): () => void {
  const node = document.createElement('style')
  node.dataset[ZNJ_STYLE_KEY] = NAMESPACE
  node.textContent = CSS
  document.head.append(node)
  return () => {
    node.remove()
  }
}

const ZNJ_STYLE_KEY = 'znAgentClientStyle'
