/**
 * Internationalization for Chinese and English.
 * Language follows the Codex UI language (localeOverride), not the HTML lang.
 *
 * Requirement §21: coverage includes settings page, card titles, status
 * words, button text, error prompts, and guidance messages.
 */

const STRINGS = {
  zh: {
    // --- Settings page ---
    settings_title: "飞书通知桥",
    settings_subtitle: "将 Codex 与飞书连接，实现结果通知与双向会话",
    general: "通用设置",
    general_subtitle: "飞书桥接的基本行为",
    enable_plugin: "启用飞书插件",
    enable_plugin_desc: "开启后在飞书中接收任务通知并支持双向交互",
    feishu_config: "飞书应用配置",
    feishu_config_desc: "配置飞书自建应用的凭证信息",
    app_id: "App ID",
    app_secret: "App Secret",
    open_id: "目标用户 Open ID",
    open_id_desc: "飞书目标用户的 Open ID，用于定向服务（明文显示）",
    appearance: "外观设置",
    appearance_desc: "配置会话群的名称与头像",
    show_project_name: "群标题显示项目名",
    show_project_name_desc: "开启后群标题显示为「项目名 - 会话标题」",
    running_avatar: "运行中头像",
    done_avatar: "完成后头像",
    display_settings: "展示设置",
    display_settings_desc: "配置私聊中展示的会话与工作区数量",
    recent_sessions_count: "私聊展示最近会话数",
    recent_workspaces_count: "私聊展示最近工作区数",
    debug_settings: "调试设置",
    debug_settings_desc: "控制调试日志的生成与写盘",
    debug_log_enabled: "调试日志",
    debug_log_enabled_desc: "开启后生成并写入独立日志文件，用于排查问题",
    api_usage: "API 使用统计",
    api_usage_desc: "查看飞书 API 调用次数（每月上限 100 万次）",
    api_usage_count: "本月调用次数",
    api_usage_daily: "最近 7 日明细",
    api_usage_reset: "重置统计",
    help: "飞书应用配置帮助",
    help_desc: "展开飞书开放平台配置说明，查看权限与消息事件设置。",
    help_show: "查看说明",
    help_hide: "收起说明",
    help_permissions: "应用权限",
    help_permissions_content:
      "在飞书开发者后台打开当前应用，进入「权限管理」。选择「应用身份权限」，从左侧分类进入「消息与群组」，把该分类下的权限全部勾选并保存。",
    help_events: "消息事件",
    help_events_content:
      "在「事件与回调 / 事件订阅」中选择长连接方式，并添加「接收消息 im.message.receive_v1」事件。这样插件才能实时收到回复并接回当前会话。",
    help_open_console: "打开飞书开发者后台",
    upload_avatar: "上传头像",
    reset_avatar: "恢复默认",
    using_default: "当前使用默认头像",
    using_custom: "当前使用自定义头像",
    upload_success: "保存成功",
    uploading: "正在读取...",
    select_image: "选择图片",
    format_error: "仅支持 PNG / JPG / WebP",
    size_error: "图片过大",
    read_error: "图片读取失败",
    test_connection: "测试连接",
    testing: "测试中...",
    test_success: "连接成功",
    test_failed: "连接失败",
    status_connected: "已连接",
    status_disconnected: "未连接",

    // --- Sidebar ---
    sidebar_label: "飞书桥接",
    sidebar_toggle_on: "飞书桥接已开启",
    sidebar_toggle_off: "飞书桥接已关闭",

    // --- Feishu cards / messages ---
    msg_group_created: "会话群已创建",
    msg_group_created_desc: "点击下方按钮即可打开该群，直接在群里继续对话",
    msg_running: "处理中",
    msg_thinking: "思考中",
    msg_executing: "执行中",
    msg_completed: "已完成",
    msg_failed: "处理失败",
    msg_duration: "耗时",
    msg_task_result: "任务结果",
    msg_task_question: "本轮问题",
    msg_question_prefix: "提问",
    msg_received: "已收到补充输入，稍后处理",
    msg_received_merged: "已收到补充输入，将并入当前任务",
    msg_reply_to_create: "直接回复此消息，就会在这个工作区创建新任务",
    msg_image_need_text: "已收到图片，请补充一段文字说明，我会把「图片 + 文字」一起发给 Codex",
    msg_no_active_sessions_new: "暂无活跃会话 — 回复下方工作区消息即可新建任务",
    msg_new_conversation_hint: "💡 回复下方任一工作区消息即可在该工作区新建任务",
    msg_recent_sessions: "最近活跃会话",
    msg_recent_workspaces: "最近活跃工作区",
    msg_error_generic: "处理时发生错误，请稍后重试",
    msg_task_done_generic: "本轮任务已完成",
    msg_welcome: "欢迎使用飞书通知桥",
    msg_input_swallowed: "未识别的操作，请参考上方引导选择会话或回复工作区消息",
    msg_new_task_creating: "正在创建新任务...",
    msg_new_task_failed: "新任务创建失败，请稍后重试",

    // --- Buttons ---
    btn_open_group: "打开群",
  },

  en: {
    settings_title: "Feishu Notify",
    settings_subtitle: "Connect Codex with Feishu for result notifications and two-way chat",
    general: "General",
    general_subtitle: "Basic behavior of the Feishu bridge",
    enable_plugin: "Enable Feishu Plugin",
    enable_plugin_desc: "Receive task notifications and enable two-way interaction in Feishu",
    feishu_config: "Feishu App Configuration",
    feishu_config_desc: "Configure your Feishu self-built app credentials",
    app_id: "App ID",
    app_secret: "App Secret",
    open_id: "Target User Open ID",
    open_id_desc: "Open ID of the target Feishu user for directed service (shown in plaintext)",
    appearance: "Appearance",
    appearance_desc: "Configure chat group name and avatars",
    show_project_name: "Show Project Name in Group Title",
    show_project_name_desc: 'Group title shows "Project - Session Title" when enabled',
    running_avatar: "Running Avatar",
    done_avatar: "Completed Avatar",
    display_settings: "Display Settings",
    display_settings_desc: "How many sessions and workspaces to show in DM",
    recent_sessions_count: "Recent Sessions in DM",
    recent_workspaces_count: "Recent Workspaces in DM",
    debug_settings: "Debug Settings",
    debug_settings_desc: "Control debug log generation and disk writing",
    debug_log_enabled: "Debug Logging",
    debug_log_enabled_desc: "Generate and write an independent log file for troubleshooting",
    api_usage: "API Usage",
    api_usage_desc: "Feishu API call count (1,000,000/month limit)",
    api_usage_count: "This Month",
    api_usage_daily: "Last 7 Days",
    api_usage_reset: "Reset",
    help: "Feishu App Setup Help",
    help_desc: "Show Feishu Open Platform setup notes for permissions and message events.",
    help_show: "Show Guide",
    help_hide: "Hide Guide",
    help_permissions: "App Permissions",
    help_permissions_content:
      "In the Feishu Developer Console, open your app and go to Permissions. Choose App identity permissions, then Messages & Groups from the sidebar, enable every permission in that category and save.",
    help_events: "Message Event",
    help_events_content:
      "In Events & Callbacks / Event Subscription, choose the long-connection mode and add the Receive Message (im.message.receive_v1) event so the plugin gets replies in real time.",
    help_open_console: "Open Feishu Developer Console",
    upload_avatar: "Upload",
    reset_avatar: "Reset",
    using_default: "Using default avatar",
    using_custom: "Using custom avatar",
    upload_success: "Saved",
    uploading: "Reading...",
    select_image: "Select Image",
    format_error: "Only PNG / JPG / WebP supported",
    size_error: "Image too large",
    read_error: "Failed to read image",
    test_connection: "Test Connection",
    testing: "Testing...",
    test_success: "Connected",
    test_failed: "Failed",
    status_connected: "Connected",
    status_disconnected: "Disconnected",

    sidebar_label: "Feishu",
    sidebar_toggle_on: "Feishu bridge enabled",
    sidebar_toggle_off: "Feishu bridge disabled",

    msg_group_created: "Chat group created",
    msg_group_created_desc: "Tap the button below to open the group and continue the conversation there",
    msg_running: "Processing",
    msg_thinking: "Thinking",
    msg_executing: "Executing",
    msg_completed: "Completed",
    msg_failed: "Failed",
    msg_duration: "Duration",
    msg_task_result: "Task result",
    msg_task_question: "This round",
    msg_question_prefix: "Q",
    msg_received: "Supplementary input received, will process shortly",
    msg_received_merged: "Supplementary input received, will merge into the current task",
    msg_reply_to_create: "Reply to this message to create a new task in this workspace",
    msg_image_need_text: "Image received. Add a text description and I'll send image + text together to Codex",
    msg_no_active_sessions_new: "No active sessions — reply to a workspace message below to start a task",
    msg_new_conversation_hint: "💡 Reply to any workspace message below to start a task there",
    msg_recent_sessions: "Recent Active Sessions",
    msg_recent_workspaces: "Recent Active Workspaces",
    msg_error_generic: "An error occurred, please try again later",
    msg_task_done_generic: "This task is complete",
    msg_welcome: "Welcome to Feishu Notify",
    msg_input_swallowed: "Unrecognized action. Follow the guidance above or reply to a workspace message",
    msg_new_task_creating: "Creating a new task...",
    msg_new_task_failed: "Failed to create the task, please try again",

    btn_open_group: "Open Group",
  },
};

let currentLang = "zh";

function setLanguage(lang) {
  if (!lang) return;
  const normalized = String(lang).toLowerCase().split("-")[0];
  if (STRINGS[normalized]) currentLang = normalized;
}

function getLanguage() {
  return currentLang;
}

function t(key) {
  return (STRINGS[currentLang] && STRINGS[currentLang][key]) || STRINGS.en[key] || key;
}

module.exports = { setLanguage, getLanguage, t, STRINGS };
