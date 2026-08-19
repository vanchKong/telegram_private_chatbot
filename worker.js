// Cloudflare Worker：Telegram 双向机器人 v5.4

// --- 配置常量 ---
const CONFIG = {
    VERIFY_ID_LENGTH: 12,
    VERIFY_EXPIRE_SECONDS: 300,         // 5分钟
    VERIFIED_EXPIRE_SECONDS: 2592000,   // 30天
    MEDIA_GROUP_EXPIRE_SECONDS: 60,
    MEDIA_GROUP_DELAY_MS: 3000,         // 3秒（从2秒增加）
    PENDING_MAX_MESSAGES: 10,           // 验证期间最多暂存的消息数
    ADMIN_CACHE_TTL_SECONDS: 300,       // 管理员权限缓存 5 分钟
    NEEDS_REVERIFY_TTL_SECONDS: 600,    // 标记需重新验证的 TTL（用于并发兜底）
    RATE_LIMIT_MESSAGE: 45,
    RATE_LIMIT_VERIFY: 3,
    RATE_LIMIT_WINDOW: 60,
    BUTTON_COLUMNS: 2,
    MAX_TITLE_LENGTH: 128,
    MAX_NAME_LENGTH: 30,
    API_TIMEOUT_MS: 10000,
    CLEANUP_BATCH_SIZE: 10,
    MAX_CLEANUP_DISPLAY: 20,
    CLEANUP_LOCK_TTL_SECONDS: 1800,     // /cleanup 防并发锁 30 分钟
    MAX_RETRY_ATTEMPTS: 3,
    THREAD_HEALTH_TTL_MS: 60000,
    // 无人回复话题：按工作日（周一至周五）计算，满 5 个工作日后自动删除（含 Telegram 话题本身）
    STALE_UNREPLIED_BUSINESS_DAYS: 5,
    STALE_CLEANUP_INTERVAL_MS: 6 * 60 * 60 * 1000,
    STALE_CLEANUP_LOCK_TTL_SECONDS: 900,
    // 清理时尽量少做 KV 读写；每轮限量删除，命令会自动续跑直到清完
    STALE_DELETE_MAX_PER_RUN: 15,
    STALE_DELETE_GAP_MS: 500,
    STALE_DELETE_MAX_RETRY: 2,
    STALE_CLEANUP_MAX_ROUNDS: 40,
    STALE_CLEANUP_CONTINUE_HEADER: "x-stale-cleanup-continue",
    MESSAGE_LINK_TTL_SECONDS: 90 * 24 * 60 * 60,
    BOT_COMMANDS_VERSION: "v5"
};

// Telegram 命令菜单：群管理员输入 / 时弹出（需 setMyCommands 注册）
const ADMIN_BOT_COMMANDS = [
    { command: "info", description: "查看当前用户信息" },
    { command: "close", description: "强制关闭当前对话" },
    { command: "open", description: "重新开启当前对话" },
    { command: "deletetopic", description: "删除当前话题（不封禁）" },
    { command: "rename", description: "备注/重命名话题标题" },
    { command: "ban", description: "封禁用户并删除话题" },
    { command: "unban", description: "解封用户（可带 UID 或引用）" },
    { command: "trust", description: "永久信任，免人机验证" },
    { command: "reset", description: "重置该用户验证状态" },
    { command: "cleanup", description: "清理已删除话题的用户数据" },
    { command: "cleanstale", description: "清理长期未回复话题" },
    { command: "setupcommands", description: "刷新本群命令菜单" }
];

const PRIVATE_BOT_COMMANDS = [
    { command: "start", description: "开始对话" }
];

// 线程健康检查缓存，减少频繁探测请求
const threadHealthCache = new Map();
// 同一实例内的并发保护：避免同一用户短时间内重复创建话题
const topicCreateInFlight = new Map();
// 管理员权限缓存（实例内）
const adminStatusCache = new Map();

// --- 本地题库 (常识题，供人机验证随机抽取) ---
const LOCAL_QUESTIONS = [
    // 原有题目
    {"question": "冰融化后会变成什么？", "correct_answer": "水", "incorrect_answers": ["石头", "木头", "火"]},
    {"question": "正常人有几只眼睛？", "correct_answer": "2", "incorrect_answers": ["1", "3", "4"]},
    {"question": "以下哪个属于水果？", "correct_answer": "香蕉", "incorrect_answers": ["白菜", "猪肉", "大米"]},
    {"question": "1 加 2 等于几？", "correct_answer": "3", "incorrect_answers": ["2", "4", "5"]},
    {"question": "5 减 2 等于几？", "correct_answer": "3", "incorrect_answers": ["1", "2", "4"]},
    {"question": "2 乘以 3 等于几？", "correct_answer": "6", "incorrect_answers": ["4", "5", "7"]},
    {"question": "10 加 5 等于几？", "correct_answer": "15", "incorrect_answers": ["10", "12", "20"]},
    {"question": "8 减 4 等于几？", "correct_answer": "4", "incorrect_answers": ["2", "3", "5"]},
    {"question": "在天上飞的交通工具是什么？", "correct_answer": "飞机", "incorrect_answers": ["汽车", "轮船", "自行车"]},
    {"question": "星期一的后面是星期几？", "correct_answer": "星期二", "incorrect_answers": ["星期日", "星期五", "星期三"]},
    {"question": "鱼通常生活在哪里？", "correct_answer": "水里", "incorrect_answers": ["树上", "土里", "火里"]},
    {"question": "我们用什么器官来听声音？", "correct_answer": "耳朵", "incorrect_answers": ["眼睛", "鼻子", "嘴巴"]},
    {"question": "晴朗的天空通常是什么颜色的？", "correct_answer": "蓝色", "incorrect_answers": ["绿色", "红色", "紫色"]},
    {"question": "太阳从哪个方向升起？", "correct_answer": "东方", "incorrect_answers": ["西方", "南方", "北方"]},
    {"question": "小狗发出的叫声通常是？", "correct_answer": "汪汪", "incorrect_answers": ["喵喵", "咩咩", "呱呱"]},
    // 算术补充
    {"question": "3 加 4 等于几？", "correct_answer": "7", "incorrect_answers": ["5", "6", "8"]},
    {"question": "9 减 3 等于几？", "correct_answer": "6", "incorrect_answers": ["3", "5", "7"]},
    {"question": "4 乘以 2 等于几？", "correct_answer": "8", "incorrect_answers": ["6", "7", "10"]},
    {"question": "12 除以 3 等于几？", "correct_answer": "4", "incorrect_answers": ["2", "3", "6"]},
    {"question": "6 加 6 等于几？", "correct_answer": "12", "incorrect_answers": ["10", "11", "14"]},
    {"question": "一周有几天？", "correct_answer": "7", "incorrect_answers": ["5", "6", "8"]},
    {"question": "一年有几个月？", "correct_answer": "12", "incorrect_answers": ["10", "11", "13"]},
    {"question": "一天有多少个小时？", "correct_answer": "24", "incorrect_answers": ["12", "20", "30"]},
    // 自然与生活
    {"question": "下雨时，人们通常会打什么？", "correct_answer": "伞", "incorrect_answers": ["扇子", "球拍", "扫帚"]},
    {"question": "夜晚天空中最亮的天体通常是？", "correct_answer": "月亮", "incorrect_answers": ["火星", "云朵", "彩虹"]},
    {"question": "蜜蜂最常采集的是什么？", "correct_answer": "花蜜", "incorrect_answers": ["沙子", "石头", "树叶"]},
    {"question": "冬天水结冰后会变成什么？", "correct_answer": "冰", "incorrect_answers": ["蒸汽", "泥土", "沙子"]},
    {"question": "消防车通常是什么颜色？", "correct_answer": "红色", "incorrect_answers": ["绿色", "紫色", "粉色"]},
    {"question": "我们用什么写字？", "correct_answer": "笔", "incorrect_answers": ["勺子", "锤子", "钥匙"]},
    {"question": "刷牙时主要清洁的是什么？", "correct_answer": "牙齿", "incorrect_answers": ["头发", "指甲", "眼镜"]},
    {"question": "医院里给人看病的人通常叫什么？", "correct_answer": "医生", "incorrect_answers": ["厨师", "司机", "演员"]},
    {"question": "学校里给学生上课的人通常叫什么？", "correct_answer": "老师", "incorrect_answers": ["警察", "邮递员", "飞行员"]},
    // 动物与食物
    {"question": "小猫发出的叫声通常是？", "correct_answer": "喵喵", "incorrect_answers": ["汪汪", "哞哞", "喔喔"]},
    {"question": "以下哪个是常见的饮料？", "correct_answer": "牛奶", "incorrect_answers": ["汽油", "油漆", "水泥"]},
    {"question": "以下哪个可以用来照明？", "correct_answer": "电灯", "incorrect_answers": ["枕头", "水杯", "鞋子"]},
    {"question": "以下哪个是蔬菜？", "correct_answer": "胡萝卜", "incorrect_answers": ["苹果", "面包", "鸡蛋"]},
    {"question": "鸟通常用什么飞翔？", "correct_answer": "翅膀", "incorrect_answers": ["鳍", "蹄子", "触角"]},
    {"question": "牛发出的叫声通常是？", "correct_answer": "哞哞", "incorrect_answers": ["喵喵", "汪汪", "吱吱"]},
    {"question": "以下哪个是常见主食？", "correct_answer": "米饭", "incorrect_answers": ["肥皂", "报纸", "电池"]},
    // 颜色、方位与常识
    {"question": "雪通常是什么颜色？", "correct_answer": "白色", "incorrect_answers": ["黑色", "绿色", "橙色"]},
    {"question": "草通常是什么颜色？", "correct_answer": "绿色", "incorrect_answers": ["蓝色", "紫色", "灰色"]},
    {"question": "太阳下山的方向是？", "correct_answer": "西方", "incorrect_answers": ["东方", "南方", "北方"]},
    {"question": "人用什么器官来看东西？", "correct_answer": "眼睛", "incorrect_answers": ["耳朵", "鼻子", "手"]},
    {"question": "人用什么器官来闻气味？", "correct_answer": "鼻子", "incorrect_answers": ["眼睛", "耳朵", "脚"]},
    {"question": "以下哪个用于开门？", "correct_answer": "钥匙", "incorrect_answers": ["梳子", "勺子", "雨伞"]},
    {"question": "以下哪个是交通工具？", "correct_answer": "火车", "incorrect_answers": ["桌子", "沙发", "衣柜"]},
    {"question": "以下哪个会发出“嘀嗒”声？", "correct_answer": "时钟", "incorrect_answers": ["石头", "棉花", "镜子"]},
    {"question": "书通常是用来做什么的？", "correct_answer": "阅读", "incorrect_answers": ["做饭", "游泳", "开车"]},
    {"question": "以下哪个是季节？", "correct_answer": "春天", "incorrect_answers": ["星期一", "中午", "小时"]},
    {"question": "以下哪个属于颜色？", "correct_answer": "黄色", "incorrect_answers": ["圆形", "方形", "三角形"]},
    {"question": "电脑的主要输入设备之一是？", "correct_answer": "键盘", "incorrect_answers": ["轮胎", "锅盖", "枕头"]},
    {"question": "手机通常可以用来做什么？", "correct_answer": "打电话", "incorrect_answers": ["做饭", "种地", "游泳"]},
    {"question": "以下哪个是常见的天气现象？", "correct_answer": "下雨", "incorrect_answers": ["吃饭", "睡觉", "走路"]},
    {"question": "以下哪个会在天上飞？", "correct_answer": "鸟", "incorrect_answers": ["鱼", "龟", "蜗牛"]},
    {"question": "以下哪个通常用来喝水？", "correct_answer": "杯子", "incorrect_answers": ["鞋子", "帽子", "手套"]}
];

// --- 辅助工具函数 ---

// 结构化日志系统
const Logger = {
    /**
     * 记录信息级别日志
     * @param {string} action - 操作名称
     * @param {object} data - 附加数据
     */
    info(action, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'INFO',
            action,
            ...data
        };
        console.log(JSON.stringify(log));
    },

    /**
     * 记录警告级别日志
     * @param {string} action - 操作名称
     * @param {object} data - 附加数据
     */
    warn(action, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'WARN',
            action,
            ...data
        };
        console.warn(JSON.stringify(log));
    },

    /**
     * 记录错误级别日志
     * @param {string} action - 操作名称
     * @param {Error|string} error - 错误对象或消息
     * @param {object} data - 附加数据
     */
    error(action, error, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'ERROR',
            action,
            error: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
            ...data
        };
        console.error(JSON.stringify(log));
    },

    /**
     * 记录调试级别日志
     * @param {string} action - 操作名称
     * @param {object} data - 附加数据
     */
    debug(action, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'DEBUG',
            action,
            ...data
        };
        console.log(JSON.stringify(log));
    }
};

// 加密安全的随机数生成
function secureRandomInt(min, max) {
    const range = max - min;
    const bytes = new Uint32Array(1);
    crypto.getRandomValues(bytes);
    return min + (bytes[0] % range);
}

function secureRandomId(length = 12) {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return Array.from(bytes).map(b => chars[b % chars.length]).join('');
}

// 安全的 JSON 获取
async function safeGetJSON(env, key, defaultValue = null) {
    try {
        const data = await env.TOPIC_MAP.get(key, { type: "json" });
        if (data === null || data === undefined) {
            return defaultValue;
        }
        if (typeof data !== 'object') {
            Logger.warn('kv_invalid_type', { key, type: typeof data });
            return defaultValue;
        }
        return data;
    } catch (e) {
        Logger.error('kv_parse_failed', e, { key });
        return defaultValue;
    }
}

function normalizeTgDescription(description) {
    return (description || "").toString().toLowerCase();
}

function isTopicMissingOrDeleted(description) {
    const desc = normalizeTgDescription(description);
    return desc.includes("thread not found") ||
           desc.includes("topic not found") ||
           desc.includes("message thread not found") ||
           desc.includes("topic deleted") ||
           desc.includes("thread deleted") ||
           desc.includes("forum topic not found") ||
           desc.includes("topic closed permanently");
}

function isTestMessageInvalid(description) {
    const desc = normalizeTgDescription(description);
    return desc.includes("message text is empty") ||
           desc.includes("bad request: message text is empty");
}

async function getOrCreateUserTopicRec(from, key, env, userId) {
    const existing = await safeGetJSON(env, key, null);
    if (existing && existing.thread_id) return existing;

    const inflight = topicCreateInFlight.get(String(userId));
    if (inflight) return await inflight;

    const p = (async () => {
        // 并发下二次确认，避免已被其他请求创建却读到旧值
        const again = await safeGetJSON(env, key, null);
        if (again && again.thread_id) return again;
        return await createTopic(from, key, env, userId);
    })();

    topicCreateInFlight.set(String(userId), p);
    try {
        return await p;
    } finally {
        if (topicCreateInFlight.get(String(userId)) === p) {
            topicCreateInFlight.delete(String(userId));
        }
    }
}

function withMessageThreadId(body, threadId) {
    if (threadId === undefined || threadId === null) return body;
    return { ...body, message_thread_id: threadId };
}

function getUserToTopicMapKey(userId, privateMessageId) {
    return `msgmap:u2t:${userId}:${privateMessageId}`;
}

function getTopicToUserMapKey(userId, topicMessageId) {
    return `msgmap:t2u:${userId}:${topicMessageId}`;
}

async function saveMessageLink(env, { userId, privateMessageId, topicMessageId }) {
    if (!userId || !privateMessageId || !topicMessageId) return;
    const ttl = CONFIG.MESSAGE_LINK_TTL_SECONDS;
    await Promise.all([
        env.TOPIC_MAP.put(getUserToTopicMapKey(userId, privateMessageId), String(topicMessageId), { expirationTtl: ttl }),
        env.TOPIC_MAP.put(getTopicToUserMapKey(userId, topicMessageId), String(privateMessageId), { expirationTtl: ttl })
    ]);
}

async function resolveTopicReplyTarget(env, userId, msg) {
    const replyId = msg?.reply_to_message?.message_id;
    if (!userId || !replyId) return null;
    const mapped = await env.TOPIC_MAP.get(getUserToTopicMapKey(userId, replyId));
    const target = Number(mapped);
    return Number.isFinite(target) ? target : null;
}

async function resolvePrivateReplyTarget(env, userId, msg) {
    const replyId = msg?.reply_to_message?.message_id;
    if (!userId || !replyId) return null;
    const mapped = await env.TOPIC_MAP.get(getTopicToUserMapKey(userId, replyId));
    const target = Number(mapped);
    return Number.isFinite(target) ? target : null;
}

function parseAdminCommand(text) {
    if (!text || !text.startsWith("/")) return null;
    const m = text.match(/^\/([a-zA-Z0-9_]+)(?:@\w+)?(?:\s+(.*))?$/s);
    if (!m) return null;
    return { command: m[1].toLowerCase(), args: (m[2] || "").trim() };
}

async function resolveThreadUserId(env, threadId) {
    if (threadId === undefined || threadId === null) return null;
    const mappedUser = await env.TOPIC_MAP.get(`thread:${threadId}`);
    if (mappedUser) return Number(mappedUser);

    const allKeys = await getAllKeys(env, "user:");
    for (const { name } of allKeys) {
        const rec = await safeGetJSON(env, name, null);
        if (rec && Number(rec.thread_id) === Number(threadId)) {
            const userId = Number(name.slice(5));
            await env.TOPIC_MAP.put(`thread:${threadId}`, String(userId));
            return userId;
        }
    }
    return null;
}

function extractUserIdFromForwardedMessage(replyMsg) {
    if (!replyMsg) return null;
    const origin = replyMsg.forward_origin;
    if (origin?.type === "user" && origin.sender_user?.id) {
        return Number(origin.sender_user.id);
    }
    if (replyMsg.forward_from?.id) {
        return Number(replyMsg.forward_from.id);
    }
    return null;
}

async function resolveCommandTargetUserId(msg, env, threadId, commandArgs) {
    if (commandArgs) {
        const uid = Number(commandArgs.split(/\s+/)[0]);
        if (Number.isFinite(uid) && uid > 0) return uid;
    }

    const fromReply = extractUserIdFromForwardedMessage(msg.reply_to_message);
    if (fromReply) return fromReply;

    if (msg.reply_to_message && threadId) {
        const threadUserId = await resolveThreadUserId(env, threadId);
        if (threadUserId) return threadUserId;
    }

    if (threadId) {
        return await resolveThreadUserId(env, threadId);
    }

    return null;
}

async function sendAdminFeedback(env, threadId, text) {
    await tgCall(env, "sendMessage", withMessageThreadId({
        chat_id: env.SUPERGROUP_ID,
        text,
        parse_mode: "Markdown"
    }, threadId));
}

async function banUserAndDeleteTopic(env, userId, notifyThreadId) {
    await env.TOPIC_MAP.put(`banned:${userId}`, "1");
    const userKey = `user:${userId}`;
    const userRec = await safeGetJSON(env, userKey, null);
    const threadId = userRec?.thread_id ?? notifyThreadId;

    if (notifyThreadId && Number(threadId) === Number(notifyThreadId)) {
        await sendAdminFeedback(env, notifyThreadId, "🚫 **用户已封禁，话题即将删除...**");
    }

    if (threadId !== undefined && threadId !== null) {
        await deleteUserTopicRecord(env, {
            userId,
            userKey,
            threadId,
            title: userRec?.title
        });
    } else if (userKey) {
        await env.TOPIC_MAP.delete(userKey);
    }
}

async function probeForumThread(env, expectedThreadId, { userId, reason, doubleCheckOnMissingThreadId = true } = {}) {
    const attemptOnce = async () => {
        const res = await tgCall(env, "sendMessage", {
            chat_id: env.SUPERGROUP_ID,
            message_thread_id: expectedThreadId,
            text: "🔎"
        });

        const actualThreadId = res.result?.message_thread_id;
        const probeMessageId = res.result?.message_id;

        // 尽可能清理探测消息（无论落到哪个话题/General）
        if (res.ok && probeMessageId) {
            try {
                await tgCall(env, "deleteMessage", {
                    chat_id: env.SUPERGROUP_ID,
                    message_id: probeMessageId
                });
            } catch (e) {
                // 删除失败不影响主流程
            }
        }

        if (!res.ok) {
            if (isTopicMissingOrDeleted(res.description)) {
                return { status: "missing", description: res.description };
            }
            if (isTestMessageInvalid(res.description)) {
                return { status: "probe_invalid", description: res.description };
            }
            return { status: "unknown_error", description: res.description };
        }

        // 关键：有些情况下 Telegram 会返回 ok 但不带 message_thread_id（常见于 General）
        if (actualThreadId === undefined || actualThreadId === null) {
            return { status: "missing_thread_id" };
        }

        if (Number(actualThreadId) !== Number(expectedThreadId)) {
            return { status: "redirected", actualThreadId };
        }

        return { status: "ok" };
    };

    const first = await attemptOnce();
    if (first.status !== "missing_thread_id" || !doubleCheckOnMissingThreadId) return first;

    // 二次探测：避免偶发字段缺失导致误判并触发重建
    const second = await attemptOnce();
    if (second.status === "missing_thread_id") {
        Logger.warn('thread_probe_missing_thread_id', { userId, expectedThreadId, reason });
    }
    return second;
}

async function resetUserVerificationAndRequireReverify(env, { userId, userKey, oldThreadId, pendingMsgId, reason }) {
    // 清理旧映射与验证状态：用户需要重新做人机验证
    await env.TOPIC_MAP.delete(`verified:${userId}`);
    await env.TOPIC_MAP.put(`needs_verify:${userId}`, "1", { expirationTtl: CONFIG.NEEDS_REVERIFY_TTL_SECONDS });
    await env.TOPIC_MAP.delete(`retry:${userId}`);

    if (userKey) {
        await env.TOPIC_MAP.delete(userKey);
    }

    if (oldThreadId !== undefined && oldThreadId !== null) {
        await env.TOPIC_MAP.delete(`thread:${oldThreadId}`);
        await env.TOPIC_MAP.delete(`thread_ok:${oldThreadId}`);
        threadHealthCache.delete(oldThreadId);
    }

    Logger.info('verification_reset_due_to_topic_loss', {
        userId,
        oldThreadId,
        pendingMsgId,
        reason
    });

    await sendVerificationChallenge(userId, env, pendingMsgId || null);
    // 供调用方识别：本轮消息未真正送达话题
    return { reset: true, reason };
}

function parseAdminIdAllowlist(env) {
    const raw = (env.ADMIN_IDS || "").toString().trim();
    if (!raw) return null;
    const ids = raw.split(/[,;\s]+/g).map(s => s.trim()).filter(Boolean);
    const set = new Set();
    for (const id of ids) {
        const n = Number(id);
        if (!Number.isFinite(n)) continue;
        set.add(String(n));
    }
    return set.size > 0 ? set : null;
}

async function isAdminUser(env, userId) {
    const allowlist = parseAdminIdAllowlist(env);
    if (allowlist && allowlist.has(String(userId))) return true;

    const cacheKey = String(userId);
    const now = Date.now();
    const cached = adminStatusCache.get(cacheKey);
    if (cached && (now - cached.ts < CONFIG.ADMIN_CACHE_TTL_SECONDS * 1000)) {
        return cached.isAdmin;
    }

    const kvKey = `admin:${userId}`;
    const kvVal = await env.TOPIC_MAP.get(kvKey);
    if (kvVal === "1" || kvVal === "0") {
        const isAdmin = kvVal === "1";
        adminStatusCache.set(cacheKey, { ts: now, isAdmin });
        return isAdmin;
    }

    try {
        const res = await tgCall(env, "getChatMember", {
            chat_id: env.SUPERGROUP_ID,
            user_id: userId
        });

        const status = res.result?.status;
        const isAdmin = res.ok && (status === "creator" || status === "administrator");
        await env.TOPIC_MAP.put(kvKey, isAdmin ? "1" : "0", { expirationTtl: CONFIG.ADMIN_CACHE_TTL_SECONDS });
        adminStatusCache.set(cacheKey, { ts: now, isAdmin });
        return isAdmin;
    } catch (e) {
        Logger.warn('admin_check_failed', { userId });
        return false;
    }
}

// 获取所有 KV keys（处理分页）
async function getAllKeys(env, prefix) {
    const allKeys = [];
    let cursor = undefined;

    do {
        const result = await env.TOPIC_MAP.list({ prefix, cursor });
        allKeys.push(...result.keys);
        cursor = result.list_complete ? undefined : result.cursor;
    } while (cursor);

    return allKeys;
}

// Fisher-Yates 洗牌算法
function shuffleArray(arr) {
    const array = [...arr];
    for (let i = array.length - 1; i > 0; i--) {
        const j = secureRandomInt(0, i + 1);
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

// 速率限制检查
async function checkRateLimit(userId, env, action = 'message', limit = 20, window = 60) {
    const key = `ratelimit:${action}:${userId}`;
    const countStr = await env.TOPIC_MAP.get(key);
    const count = parseInt(countStr || "0");

    if (count >= limit) {
        return { allowed: false, remaining: 0 };
    }

    await env.TOPIC_MAP.put(key, String(count + 1), { expirationTtl: window });
    return { allowed: true, remaining: limit - count - 1 };
}

/** 按东八区取星期几（0=周日 ... 6=周六） */
function getShanghaiWeekday(ms) {
    return new Date(ms + 8 * 3600 * 1000).getUTCDay();
}

/** 从起始时间起累加 N 个工作日（跳过周六日） */
function addBusinessDays(startMs, days) {
    let remaining = days;
    let ts = startMs;
    while (remaining > 0) {
        ts += 24 * 60 * 60 * 1000;
        const weekday = getShanghaiWeekday(ts);
        if (weekday !== 0 && weekday !== 6) remaining--;
    }
    return ts;
}

/** 从当前时间往回推 N 个工作日 */
function msBeforeBusinessDays(days, fromMs = Date.now()) {
    let remaining = days;
    let ts = fromMs;
    while (remaining > 0) {
        ts -= 24 * 60 * 60 * 1000;
        const weekday = getShanghaiWeekday(ts);
        if (weekday !== 0 && weekday !== 6) remaining--;
    }
    return ts;
}

function isStaleUnrepliedTopic(rec, now = Date.now()) {
    if (!rec || !rec.thread_id) return false;
    if (rec.has_dialogue) return false;
    if (!rec.unreplied_since || !Number.isFinite(Number(rec.unreplied_since))) return false;
    const deadline = addBusinessDays(Number(rec.unreplied_since), CONFIG.STALE_UNREPLIED_BUSINESS_DAYS);
    return now >= deadline;
}

function isLegacyTopicRecord(rec) {
    // 旧数据：没有新字段，无法证明管理员曾回复过
    return !!(rec && rec.thread_id && !rec.track_stale && !rec.created_at && !rec.has_dialogue);
}

/** 从 Telegram 消息对象取接收时间（秒级 date → 毫秒） */
function getMessageReceiveTimeMs(msg) {
    const sec = Number(msg?.date);
    if (!Number.isFinite(sec) || sec <= 0) return null;
    return sec * 1000;
}

/**
 * 用户发来消息且尚无管理员回复时，按「消息接收时间」记录等待起点。
 * 热路径只使用传入的 receivedAtMs，绝不在此探测话题历史。
 */
async function markUserUnreplied(env, userKey, rec, receivedAtMs = null) {
    if (!rec || rec.has_dialogue) return rec;

    const ts = Number(receivedAtMs);
    if (!Number.isFinite(ts) || ts <= 0) return rec;

    const existing = Number(rec.unreplied_since);
    if (Number.isFinite(existing) && existing > 0 && existing <= ts && rec.receive_time_resolved) {
        return rec;
    }

    const next = {
        ...rec,
        track_stale: true,
        has_dialogue: false,
        unreplied_since: (Number.isFinite(existing) && existing > 0 && existing < ts) ? existing : ts,
        receive_time_resolved: true
    };
    if (rec.unreplied_since === next.unreplied_since && rec.receive_time_resolved && rec.track_stale) {
        return rec;
    }

    await env.TOPIC_MAP.put(userKey, JSON.stringify(next));
    return next;
}

/**
 * 清理判定（纯内存，不写 KV）：
 * - 已有对话 → 不删
 * - 已有 unreplied_since 且超期 → 删
 * - 旧数据无计时字段 → 视为超期未回复（可删）
 */
function evaluateStaleForCleanup(rec, now = Date.now()) {
    if (!rec || !rec.thread_id || rec.has_dialogue) {
        return { stale: false, rec };
    }
    if (rec.unreplied_since && Number.isFinite(Number(rec.unreplied_since))) {
        return { stale: isStaleUnrepliedTopic(rec, now), rec };
    }
    // 旧记录或尚未写入计时：按超期未回复处理（不落盘，省 KV 写）
    if (isLegacyTopicRecord(rec) || (!rec.receive_time_resolved && !rec.has_dialogue)) {
        const assumed = {
            ...rec,
            has_dialogue: false,
            unreplied_since: msBeforeBusinessDays(CONFIG.STALE_UNREPLIED_BUSINESS_DAYS + 1)
        };
        return { stale: true, rec: assumed };
    }
    return { stale: false, rec };
}

/** 管理员真正回复用户后，标记为已有对话，禁止自动删除 */
async function markTopicHasDialogue(env, userId) {
    const userKey = `user:${userId}`;
    const rec = await safeGetJSON(env, userKey, null);
    if (!rec || rec.has_dialogue) return;
    rec.has_dialogue = true;
    rec.track_stale = true;
    rec.unreplied_since = null;
    await env.TOPIC_MAP.put(userKey, JSON.stringify(rec));
    Logger.info('topic_marked_has_dialogue', { userId, threadId: rec.thread_id });
}

async function sleep(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitedResult(res) {
    const desc = normalizeTgDescription(res?.description);
    return !!res && !res.ok && (desc.includes("too many requests") || res.error_code === 429);
}

/** 带限流重试的 Telegram 调用（清理专用） */
async function tgCallRespectingRateLimit(env, method, body, {
    maxRetry = CONFIG.STALE_DELETE_MAX_RETRY
} = {}) {
    for (let attempt = 0; attempt <= maxRetry; attempt++) {
        const res = await tgCall(env, method, body);
        if (res.ok || !isRateLimitedResult(res)) return res;

        const retryAfterSec = Number(res.parameters?.retry_after) || 3;
        const waitMs = Math.min(Math.max(retryAfterSec, 1) * 1000, 20000);
        Logger.warn('telegram_rate_limit_backoff', {
            method,
            attempt,
            retryAfterSec,
            waitMs
        });
        if (attempt >= maxRetry) return res;
        await sleep(waitMs);
    }
    return { ok: false, description: "rate limit retries exhausted" };
}

async function deleteUserTopicRecord(env, { userId, userKey, threadId, title }) {
    let telegramDeleted = false;
    let alreadyGone = false;

    if (threadId !== undefined && threadId !== null) {
        const delRes = await tgCallRespectingRateLimit(env, "deleteForumTopic", {
            chat_id: env.SUPERGROUP_ID,
            message_thread_id: threadId
        });

        if (delRes.ok) {
            telegramDeleted = true;
            Logger.info('telegram_forum_topic_deleted', { userId, threadId, title });
        } else if (isRateLimitedResult(delRes)) {
            Logger.warn('delete_forum_topic_rate_limited', {
                userId,
                threadId,
                title,
                retryAfter: delRes.parameters?.retry_after
            });
            return {
                telegramDeleted: false,
                rateLimited: true,
                retryAfter: delRes.parameters?.retry_after || 3
            };
        } else if (isTopicMissingOrDeleted(delRes.description)) {
            alreadyGone = true;
            Logger.info('telegram_forum_topic_already_gone', {
                userId,
                threadId,
                title,
                description: delRes.description
            });
        } else {
            Logger.warn('delete_forum_topic_failed', {
                userId,
                threadId,
                title,
                description: delRes.description,
                errorCode: delRes.error_code
            });
            return {
                telegramDeleted: false,
                failed: true,
                description: delRes.description
            };
        }

        // 只删两个核心 key，减少 KV 操作（其余 needs_verify/retry 等有 TTL 或可忽略）
        await env.TOPIC_MAP.delete(`thread:${threadId}`);
        threadHealthCache.delete(threadId);
    }

    if (userKey) await env.TOPIC_MAP.delete(userKey);

    Logger.info('stale_unreplied_topic_deleted', {
        userId,
        threadId,
        title,
        telegramDeleted,
        alreadyGone
    });
    return { telegramDeleted, alreadyGone };
}

/**
 * 自动清理：用户发过消息但管理员从未回复，且已满 5 个工作日的话题。
 * 尽量少读写 KV：不预写标定、不扫全量做迁移；每轮限量删除，下轮继续。
 */
async function cleanupStaleUnrepliedTopics(env, { deleteLimit } = {}) {
    const lockKey = "stale_cleanup:lock";
    const locked = await env.TOPIC_MAP.get(lockKey);
    if (locked) {
        Logger.debug('stale_cleanup_skipped_locked');
        return { cleaned: 0, telegramDeleted: 0, skipped: true };
    }

    await env.TOPIC_MAP.put(lockKey, "1", { expirationTtl: CONFIG.STALE_CLEANUP_LOCK_TTL_SECONDS });
    let cleaned = 0;
    let telegramDeleted = 0;
    let scanned = 0;
    let rateLimited = false;
    let hitDeleteCap = false;
    let retryAfterSec = 0;
    const deletedTitles = [];
    const maxDelete = Number.isFinite(deleteLimit) ? deleteLimit : CONFIG.STALE_DELETE_MAX_PER_RUN;

    try {
        let cursor = undefined;
        const now = Date.now();
        outer:
        do {
            const result = await env.TOPIC_MAP.list({ prefix: "user:", cursor });
            const names = (result.keys || []).map(k => k.name);

            for (const name of names) {
                if (cleaned >= maxDelete) {
                    hitDeleteCap = true;
                    break outer;
                }

                scanned++;
                try {
                    const rec = await safeGetJSON(env, name, null);
                    if (!rec || !rec.thread_id || rec.has_dialogue) continue;

                    const evaluated = evaluateStaleForCleanup(rec, now);
                    if (!evaluated.stale) continue;

                    const userId = name.slice(5);

                    // 仅对「即将删除」的记录查一次 trusted，避免全表额外读
                    const verifyStatus = await env.TOPIC_MAP.get(`verified:${userId}`);
                    if (verifyStatus === "trusted") {
                        // 写一次保护标记，之后扫描可直接跳过（省后续 verified 读）
                        const protectedRec = {
                            ...rec,
                            track_stale: true,
                            has_dialogue: true,
                            unreplied_since: null,
                            receive_time_resolved: true
                        };
                        await env.TOPIC_MAP.put(name, JSON.stringify(protectedRec));
                        Logger.info('legacy_topic_protected_trusted', { userId, threadId: rec.thread_id });
                        continue;
                    }

                    const del = await deleteUserTopicRecord(env, {
                        userId,
                        userKey: name,
                        threadId: rec.thread_id,
                        title: rec.title || "未知"
                    });

                    if (del?.rateLimited) {
                        rateLimited = true;
                        retryAfterSec = Number(del.retryAfter) || 5;
                        break outer;
                    }
                    if (del?.failed) continue;

                    cleaned++;
                    if (del?.telegramDeleted) telegramDeleted++;
                    if (deletedTitles.length < CONFIG.MAX_CLEANUP_DISPLAY) {
                        deletedTitles.push({
                            userId,
                            title: rec.title || "未知",
                            telegramDeleted: !!del?.telegramDeleted
                        });
                    }

                    await sleep(CONFIG.STALE_DELETE_GAP_MS);
                } catch (e) {
                    Logger.error('stale_cleanup_item_error', e, { key: name });
                }
            }

            cursor = result.list_complete ? undefined : result.cursor;
        } while (cursor);

        await env.TOPIC_MAP.put("stale_cleanup:last_run", String(Date.now()));
        Logger.info('stale_cleanup_completed', {
            cleaned,
            telegramDeleted,
            scanned,
            rateLimited,
            hitDeleteCap
        });
        return {
            cleaned,
            telegramDeleted,
            scanned,
            migrated: 0,
            deletedTitles,
            rateLimited,
            hitDeleteCap,
            retryAfterSec,
            incomplete: hitDeleteCap || rateLimited,
            skipped: false
        };
    } catch (e) {
        Logger.error('stale_cleanup_failed', e);
        return {
            cleaned,
            telegramDeleted,
            scanned,
            migrated: 0,
            deletedTitles,
            rateLimited,
            hitDeleteCap,
            retryAfterSec,
            incomplete: true,
            skipped: false,
            error: e instanceof Error ? e.message : String(e)
        };
    } finally {
        await env.TOPIC_MAP.delete(lockKey);
    }
}

function getCleanupContinueToken(env) {
    return `stale:${String(env.BOT_TOKEN || "").slice(-24)}`;
}

function getWorkerBaseUrl(env, fallbackUrl) {
    if (env.WORKER_URL) return String(env.WORKER_URL).replace(/\/$/, "");
    if (fallbackUrl) {
        try {
            return new URL(fallbackUrl).origin;
        } catch (_) {}
    }
    return "https://telegram-private-chatbot.vanch.workers.dev";
}

/**
 * 分批清理并自动续跑：遇 Telegram 限流则等待，再通过自调用开启下一轮，直到清完或达安全上限。
 */
async function runStaleCleanupChain(env, ctx, {
    threadId = null,
    workerUrl = null,
    round = 1,
    totalCleaned = 0,
    totalTgDeleted = 0,
    quiet = false
} = {}) {
    const result = await cleanupStaleUnrepliedTopics(env, {
        deleteLimit: CONFIG.STALE_DELETE_MAX_PER_RUN
    });

    if (result.skipped) {
        if (!quiet && threadId) {
            await tgCall(env, "sendMessage", withMessageThreadId({
                chat_id: env.SUPERGROUP_ID,
                text: "⏳ 已有清理任务在运行，请稍后再试。",
                parse_mode: "Markdown"
            }, threadId));
        }
        return result;
    }

    const sumCleaned = totalCleaned + (result.cleaned || 0);
    const sumTg = totalTgDeleted + (result.telegramDeleted || 0);
    const shouldContinue = !!result.incomplete && round < CONFIG.STALE_CLEANUP_MAX_ROUNDS;

    if (!quiet && threadId) {
        let text = `🧹 **清理进度** 第 ${round} 轮\n`;
        text += `- 本轮清理: ${result.cleaned || 0}（累计 ${sumCleaned}）\n`;
        text += `- Telegram 已删: ${result.telegramDeleted || 0}（累计 ${sumTg}）\n`;
        text += `- 本轮扫描: ${result.scanned || 0}\n`;
        if (result.rateLimited) {
            text += `\n⏳ 触发限流，等待约 ${result.retryAfterSec || 5}s 后自动继续...`;
        } else if (shouldContinue) {
            text += `\n↪️ 未清完，自动开始下一轮...`;
        } else {
            text += `\n✅ **全部处理完成**`;
            if (result.error) text += `\n⚠️ 最后一轮错误: \`${result.error}\``;
            text += `\n\n💡 已聊过的话题 / 永久信任用户不会删除。`;
        }
        await tgCall(env, "sendMessage", withMessageThreadId({
            chat_id: env.SUPERGROUP_ID,
            text,
            parse_mode: "Markdown"
        }, threadId));
    }

    if (!shouldContinue) {
        Logger.info('stale_cleanup_chain_done', {
            round,
            sumCleaned,
            sumTg,
            incomplete: result.incomplete
        });
        return { ...result, sumCleaned, sumTg, round, done: true };
    }

    const waitMs = result.rateLimited
        ? Math.min(Math.max((result.retryAfterSec || 5) * 1000, 3000), 30000)
        : 1200;
    await sleep(waitMs);

    const baseUrl = getWorkerBaseUrl(env, workerUrl);
    try {
        const contRes = await fetch(baseUrl, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                [CONFIG.STALE_CLEANUP_CONTINUE_HEADER]: getCleanupContinueToken(env)
            },
            body: JSON.stringify({
                threadId,
                workerUrl: baseUrl,
                round: round + 1,
                totalCleaned: sumCleaned,
                totalTgDeleted: sumTg,
                quiet
            })
        });
        Logger.info('stale_cleanup_chain_scheduled', {
            round: round + 1,
            status: contRes.status,
            waitMs
        });
    } catch (e) {
        Logger.error('stale_cleanup_chain_schedule_failed', e, { round, baseUrl });
        if (!quiet && threadId) {
            await tgCall(env, "sendMessage", withMessageThreadId({
                chat_id: env.SUPERGROUP_ID,
                text: `⚠️ 自动续跑失败，请稍后再次发送 /cleanstale\n已累计清理: ${sumCleaned}`,
                parse_mode: "Markdown"
            }, threadId));
        }
    }

    return { ...result, sumCleaned, sumTg, round, done: false };
}

function normalizeEnv(env) {
    return {
        ...env,
        SUPERGROUP_ID: String(env.SUPERGROUP_ID),
        BOT_TOKEN: String(env.BOT_TOKEN)
    };
}

async function registerBotCommands(env) {
    const supergroupId = Number(env.SUPERGROUP_ID);
    const results = await Promise.all([
        tgCall(env, "setMyCommands", {
            commands: PRIVATE_BOT_COMMANDS,
            scope: { type: "all_private_chats" }
        }),
        tgCall(env, "setMyCommands", {
            commands: ADMIN_BOT_COMMANDS,
            scope: { type: "all_chat_administrators" }
        }),
        tgCall(env, "setMyCommands", {
            commands: ADMIN_BOT_COMMANDS,
            scope: { type: "chat_administrators", chat_id: supergroupId }
        }),
        // 论坛话题客户端常只认 group scope；非管理员虽能看到补全，执行仍由 isAdminUser 拦截
        tgCall(env, "setMyCommands", {
            commands: ADMIN_BOT_COMMANDS,
            scope: { type: "all_group_chats" }
        }),
        tgCall(env, "setMyCommands", {
            commands: ADMIN_BOT_COMMANDS,
            scope: { type: "chat", chat_id: supergroupId }
        })
    ]);

    const failed = results.filter(r => !r.ok);
    if (failed.length) {
        Logger.warn('bot_commands_register_partial_failed', {
            errors: failed.map(r => r.description)
        });
        return { ok: false, description: failed[0].description };
    }
    return { ok: true };
}

async function ensureBotCommandsRegistered(env, { force = false } = {}) {
    try {
        const marker = `bot_commands:${CONFIG.BOT_COMMANDS_VERSION}`;
        if (!force) {
            const already = await env.TOPIC_MAP.get(marker);
            if (already === "1") return { ok: true, skipped: true };
        }
        const res = await registerBotCommands(env);
        if (res.ok) {
            await env.TOPIC_MAP.put(marker, "1");
            Logger.info('bot_commands_registered', { version: CONFIG.BOT_COMMANDS_VERSION, force });
        }
        return res;
    } catch (e) {
        Logger.error('bot_commands_register_failed', e);
        return { ok: false, description: String(e?.message || e) };
    }
}

export default {
  async fetch(request, env, ctx) {
    // 环境自检
    if (!env.TOPIC_MAP) return new Response("Error: KV 'TOPIC_MAP' not bound.");
    if (!env.BOT_TOKEN) return new Response("Error: BOT_TOKEN not set.");
    if (!env.SUPERGROUP_ID) return new Response("Error: SUPERGROUP_ID not set.");

    // 【修复 #7】规范化环境变量，统一为字符串类型
    const normalizedEnv = normalizeEnv(env);

    // 验证 SUPERGROUP_ID 格式
    if (!normalizedEnv.SUPERGROUP_ID.startsWith("-100")) {
        return new Response("Error: SUPERGROUP_ID must start with -100");
    }

    // 注意：不要在处理 webhook 前并行跑清理。
    // 旧实现会在 waitUntil 里大量 forwardMessage，抢光子请求配额，导致验证/回信发不出去。

    // 后台注册命令菜单（有 KV 标记，不会每次请求都打 Telegram API）
    const url = new URL(request.url);
    if (url.searchParams.get("register_commands") === "1") {
        const res = await ensureBotCommandsRegistered(normalizedEnv, { force: true });
        return new Response(JSON.stringify({
            ok: res.ok,
            skipped: !!res.skipped,
            description: res.description || null,
            version: CONFIG.BOT_COMMANDS_VERSION
        }), { headers: { "Content-Type": "application/json" } });
    }
    ctx.waitUntil(ensureBotCommandsRegistered(normalizedEnv));

    if (request.method !== "POST") return new Response("OK");

    // 内部续跑：/cleanstale 自动分批清完（带鉴权头，避免外部滥用）
    const continueToken = request.headers.get(CONFIG.STALE_CLEANUP_CONTINUE_HEADER);
    if (continueToken && continueToken === getCleanupContinueToken(normalizedEnv)) {
        let payload = {};
        try {
            payload = await request.json();
        } catch (_) {}
        ctx.waitUntil(runStaleCleanupChain(normalizedEnv, ctx, {
            threadId: payload.threadId ?? null,
            workerUrl: payload.workerUrl || request.url,
            round: Number(payload.round) || 1,
            totalCleaned: Number(payload.totalCleaned) || 0,
            totalTgDeleted: Number(payload.totalTgDeleted) || 0,
            quiet: !!payload.quiet
        }));
        return new Response("OK");
    }

    // 验证 Content-Type
    const contentType = request.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
        Logger.warn('invalid_content_type', { contentType });
        return new Response("OK");
    }

    let update;
    try {
      update = await request.json();

      // 验证基本结构
      if (!update || typeof update !== 'object') {
          Logger.warn('invalid_json_structure', { update: typeof update });
          return new Response("OK");
      }
    } catch (e) {
      Logger.error('json_parse_failed', e);
      return new Response("OK");
    }

    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query, normalizedEnv, ctx);
      return new Response("OK");
    }

    const msg = update.message;
    if (!msg) return new Response("OK");

    ctx.waitUntil(flushExpiredMediaGroups(normalizedEnv, Date.now()));

    if (msg.chat && msg.chat.type === "private") {
      try {
        await handlePrivateMessage(msg, normalizedEnv, ctx);
      } catch (e) {
        // 不向用户泄露技术细节
        const errText = `⚠️ 系统繁忙，请稍后再试。`;
        await tgCall(normalizedEnv, "sendMessage", { chat_id: msg.chat.id, text: errText });
        Logger.error('private_message_failed', e, { userId: msg.chat.id });
      }
      return new Response("OK");
    }

    // 【修复 #7】使用字符串比较
    if (msg.chat && String(msg.chat.id) === normalizedEnv.SUPERGROUP_ID) {
        if (msg.forum_topic_closed && msg.message_thread_id) {
            await updateThreadStatus(msg.message_thread_id, true, normalizedEnv);
            return new Response("OK");
        }
        if (msg.forum_topic_reopened && msg.message_thread_id) {
            await updateThreadStatus(msg.message_thread_id, false, normalizedEnv);
            return new Response("OK");
        }
        // 创建/编辑话题等服务消息不能 copy，也绝不能当管理员回信转发
        if (
            msg.forum_topic_created ||
            msg.forum_topic_edited ||
            msg.general_forum_topic_hidden ||
            msg.general_forum_topic_unhidden ||
            msg.forum_topic_closed ||
            msg.forum_topic_reopened
        ) {
            return new Response("OK");
        }
        // 【修复】支持 General 话题和普通话题
        // General 话题的 message_thread_id 可能不存在，或者等于 1
        const text = (msg.text || "").trim();
        const isCommand = !!text && text.startsWith("/");
        if (msg.message_thread_id || isCommand) {
            await handleAdminReply(msg, normalizedEnv, ctx, request.url);
            return new Response("OK");
        }
    }

    return new Response("OK");
  },

  // Cron 触发（需在 wrangler.toml / Dashboard 配置 triggers.crons）
  async scheduled(event, env, ctx) {
    if (!env.TOPIC_MAP || !env.BOT_TOKEN || !env.SUPERGROUP_ID) return;
    const normalizedEnv = normalizeEnv(env);
    ctx.waitUntil(ensureBotCommandsRegistered(normalizedEnv));
    ctx.waitUntil(runStaleCleanupChain(normalizedEnv, ctx, { quiet: true }));
  },
};

// ---------------- 核心业务逻辑 ----------------

async function handlePrivateMessage(msg, env, ctx) {
  const userId = msg.chat.id;
  const key = `user:${userId}`;

  // 速率限制检查
  const rateLimit = await checkRateLimit(userId, env, 'message', CONFIG.RATE_LIMIT_MESSAGE, CONFIG.RATE_LIMIT_WINDOW);
  if (!rateLimit.allowed) {
      await tgCall(env, "sendMessage", {
          chat_id: userId,
          text: "⚠️ 发送过于频繁，请稍后再试。"
      });
      return;
  }

  // 拦截普通用户发送的指令
  if (msg.text && msg.text.startsWith("/") && msg.text.trim() !== "/start") {
      return;
  }

  const isBanned = await env.TOPIC_MAP.get(`banned:${userId}`);
  if (isBanned) return;

  const verified = await env.TOPIC_MAP.get(`verified:${userId}`);

  if (!verified) {
    const isStart = msg.text && msg.text.trim() === "/start";
    const pendingMsgId = isStart ? null : msg.message_id;
    await sendVerificationChallenge(userId, env, pendingMsgId);
    return;
  }

  await forwardToTopic(msg, userId, key, env, ctx);
}

async function forwardToTopic(msg, userId, key, env, ctx) {
    // 并发兜底：如果已被标记为需要重新验证，直接发起验证并暂停转发/建话题
    const needsVerify = await env.TOPIC_MAP.get(`needs_verify:${userId}`);
    if (needsVerify) {
        await sendVerificationChallenge(userId, env, msg.message_id || null);
        return { ok: false, reason: "needs_verify" };
    }

    // 【修复 #4】使用安全的 JSON 解析
    let rec = await safeGetJSON(env, key, null);
    let justCreated = false;

    if (rec && rec.closed) {
        await tgCall(env, "sendMessage", { chat_id: userId, text: "🚫 当前对话已被管理员关闭。" });
        return { ok: false, reason: "closed" };
    }

    // 【修复 #5】重试计数器，防止无限循环
    const retryKey = `retry:${userId}`;
    let retryCount = parseInt(await env.TOPIC_MAP.get(retryKey) || "0");

    if (retryCount > CONFIG.MAX_RETRY_ATTEMPTS) {
        await tgCall(env, "sendMessage", {
            chat_id: userId,
            text: "❌ 系统繁忙，请稍后再试。"
        });
        await env.TOPIC_MAP.delete(retryKey);
        return { ok: false, reason: "retry_exhausted" };
    }

    if (!rec || !rec.thread_id) {
        rec = await getOrCreateUserTopicRec(msg.from, key, env, userId);
        if (!rec || !rec.thread_id) {
            throw new Error("创建话题失败");
        }
        justCreated = true;
        Logger.info('topic_created_for_user', { userId, threadId: rec.thread_id, title: rec.title });
    }

    // 补建 thread->user 映射（兼容旧数据）
    if (rec && rec.thread_id) {
        const mappedUser = await env.TOPIC_MAP.get(`thread:${rec.thread_id}`);
        if (!mappedUser) {
            await env.TOPIC_MAP.put(`thread:${rec.thread_id}`, String(userId));
        }
    }

    // 【修复1】验证话题是否仍然存在（带缓存，降低探测频率）
    // 刚创建的话题跳过探测：Telegram 常不回 message_thread_id，旧逻辑会误判并删掉话题形成死循环
    if (rec && rec.thread_id && !justCreated) {
        const cacheKey = rec.thread_id;
        const now = Date.now();
        const cached = threadHealthCache.get(cacheKey);
        const withinTTL = cached && (now - cached.ts < CONFIG.THREAD_HEALTH_TTL_MS);

        if (!withinTTL) {
            // 跨节点缓存：避免由于 Workers 多 PoP 导致每次都做健康探测
            const kvHealthKey = `thread_ok:${rec.thread_id}`;
            const kvHealthOk = await env.TOPIC_MAP.get(kvHealthKey);
            if (kvHealthOk === "1") {
                threadHealthCache.set(cacheKey, { ts: now, ok: true });
            } else {
            const probe = await probeForumThread(env, rec.thread_id, { userId, reason: "health_check" });

            // 仅在明确缺失/重定向时重置；missing_thread_id 过于常见，不能当作话题已死
            if (probe.status === "redirected" || probe.status === "missing") {
                    await resetUserVerificationAndRequireReverify(env, {
                        userId,
                        userKey: key,
                        oldThreadId: rec.thread_id,
                        pendingMsgId: msg.message_id,
                        reason: `health_check:${probe.status}`
                    });
                    return { ok: false, reason: `health_check:${probe.status}` };
            } else if (probe.status === "missing_thread_id") {
                Logger.warn('topic_health_probe_missing_thread_id_ignored', {
                    userId,
                    threadId: rec.thread_id
                });
                // 乐观放行，避免误杀有效话题
                threadHealthCache.set(cacheKey, { ts: now, ok: true });
                await env.TOPIC_MAP.put(kvHealthKey, "1", { expirationTtl: Math.ceil(CONFIG.THREAD_HEALTH_TTL_MS / 1000) });
            } else if (probe.status === "probe_invalid") {
                Logger.warn('topic_health_probe_invalid_message', {
                    userId,
                    threadId: rec.thread_id,
                    errorDescription: probe.description
                });

                // 仍然设置短 TTL，避免每条消息都探测（并误触发重建）
                threadHealthCache.set(cacheKey, { ts: now, ok: true });
                await env.TOPIC_MAP.put(kvHealthKey, "1", { expirationTtl: Math.ceil(CONFIG.THREAD_HEALTH_TTL_MS / 1000) });
            } else if (probe.status === "unknown_error") {
                Logger.warn('topic_test_failed_unknown', {
                    userId,
                    threadId: rec.thread_id,
                    errorDescription: probe.description
                });
            } else {
                await env.TOPIC_MAP.delete(retryKey);
                threadHealthCache.set(cacheKey, { ts: now, ok: true });
                await env.TOPIC_MAP.put(kvHealthKey, "1", { expirationTtl: Math.ceil(CONFIG.THREAD_HEALTH_TTL_MS / 1000) });
            }
            }
        }
    }

    const replyToTopicMessageId = await resolveTopicReplyTarget(env, userId, msg);

    if (msg.media_group_id) {
        rec = await markUserUnreplied(env, key, rec, getMessageReceiveTimeMs(msg));
        await handleMediaGroup(msg, env, ctx, {
            direction: "p2t",
            targetChat: env.SUPERGROUP_ID,
            threadId: rec.thread_id
        });
        return { ok: true, threadId: rec.thread_id };
    }

    const forwardBody = {
        chat_id: env.SUPERGROUP_ID,
        from_chat_id: userId,
        message_id: msg.message_id,
        message_thread_id: rec.thread_id,
    };
    if (replyToTopicMessageId) {
        forwardBody.reply_to_message_id = replyToTopicMessageId;
    }
    const res = await tgCall(env, "forwardMessage", forwardBody);

    // 检测 Telegram 静默重定向到 General 的情况
    const resThreadId = res.result?.message_thread_id;
    if (res.ok && resThreadId !== undefined && resThreadId !== null && Number(resThreadId) !== Number(rec.thread_id)) {
        Logger.warn('forward_redirected_to_general', {
            userId,
            expectedThreadId: rec.thread_id,
            actualThreadId: resThreadId
        });

        // 删除误投到 General 的消息
        if (res.result?.message_id) {
            try {
                await tgCall(env, "deleteMessage", {
                    chat_id: env.SUPERGROUP_ID,
                    message_id: res.result.message_id
                });
            } catch (e) {
                // 删除失败不影响重发
            }
        }
        await resetUserVerificationAndRequireReverify(env, {
            userId,
            userKey: key,
            oldThreadId: rec.thread_id,
            pendingMsgId: msg.message_id,
            reason: "forward_redirected_to_general"
        });
        return { ok: false, reason: "forward_redirected_to_general" };
    }

    // 兜底：部分情况下 Telegram 返回 ok 但不带 message_thread_id
    // 刚创建的话题常见此现象，不能直接拆掉重建；仅对旧话题且探测明确失败时重置
    if (res.ok && (resThreadId === undefined || resThreadId === null)) {
        if (justCreated) {
            Logger.warn('forward_missing_thread_id_after_create_ignored', {
                userId,
                expectedThreadId: rec.thread_id
            });
        } else {
            const probe = await probeForumThread(env, rec.thread_id, {
                userId,
                reason: "forward_result_missing_thread_id",
                doubleCheckOnMissingThreadId: true
            });
            if (probe.status === "missing" || probe.status === "redirected") {
                Logger.warn('forward_suspected_redirect_or_missing', {
                    userId,
                    expectedThreadId: rec.thread_id,
                    probeStatus: probe.status,
                    probeDescription: probe.description
                });

                if (res.result?.message_id) {
                    try {
                        await tgCall(env, "deleteMessage", {
                            chat_id: env.SUPERGROUP_ID,
                            message_id: res.result.message_id
                        });
                    } catch (e) {
                        // 删除失败不影响重发
                    }
                }
                await resetUserVerificationAndRequireReverify(env, {
                    userId,
                    userKey: key,
                    oldThreadId: rec.thread_id,
                    pendingMsgId: msg.message_id,
                    reason: `forward_missing_thread_id:${probe.status}`
                });
                return { ok: false, reason: `forward_missing_thread_id:${probe.status}` };
            }
            Logger.warn('forward_missing_thread_id_probe_nonfatal', {
                userId,
                expectedThreadId: rec.thread_id,
                probeStatus: probe.status
            });
        }
    }

    // 【修复2】增强错误处理，双重保险
    // 如果上面的测试没有捕获到，这里再次检测
    if (!res.ok) {
        const desc = normalizeTgDescription(res.description);
        if (isTopicMissingOrDeleted(desc)) {
            Logger.warn('forward_failed_topic_missing', {
                userId,
                threadId: rec.thread_id,
                errorDescription: res.description
            });
            await resetUserVerificationAndRequireReverify(env, {
                userId,
                userKey: key,
                oldThreadId: rec.thread_id,
                pendingMsgId: msg.message_id,
                reason: "forward_failed_topic_missing"
            });
            return { ok: false, reason: "forward_failed_topic_missing" };
        }

        if (desc.includes("chat not found")) throw new Error(`群组ID错误: ${env.SUPERGROUP_ID}`);
        if (desc.includes("not enough rights")) throw new Error("机器人权限不足 (需 Manage Topics)");

        // 如果forwardMessage失败，尝试使用copyMessage作为降级方案
        const copyRes = await tgCall(env, "copyMessage", {
            chat_id: env.SUPERGROUP_ID,
            from_chat_id: userId,
            message_id: msg.message_id,
            message_thread_id: rec.thread_id,
            ...(replyToTopicMessageId ? { reply_to_message_id: replyToTopicMessageId } : {})
        });
        if (copyRes.ok) {
            await markUserUnreplied(env, key, rec, getMessageReceiveTimeMs(msg));
            if (copyRes.result?.message_id) {
                await saveMessageLink(env, {
                    userId,
                    privateMessageId: msg.message_id,
                    topicMessageId: copyRes.result.message_id
                });
            }
            return { ok: true, threadId: rec.thread_id, via: "copyMessage" };
        }
        Logger.error('forward_and_copy_failed', copyRes.description, {
            userId,
            threadId: rec.thread_id,
            forwardDescription: res.description
        });
        return { ok: false, reason: "forward_and_copy_failed" };
    }

    // 转发成功：按消息接收时间开始计算“长期未回复”等待时间
    await markUserUnreplied(env, key, rec, getMessageReceiveTimeMs(msg));
    if (res.result?.message_id) {
        await saveMessageLink(env, {
            userId,
            privateMessageId: msg.message_id,
            topicMessageId: res.result.message_id
        });
    }
    return { ok: true, threadId: rec.thread_id };
}

async function handleAdminReply(msg, env, ctx, workerUrl = null) {
  const threadId = msg.message_thread_id;
  const text = (msg.text || "").trim();
  const senderId = msg.from?.id;

  // 忽略机器人自身消息（含 createForumTopic 产生的话题根服务消息）
  if (msg.from?.is_bot) {
      Logger.debug('admin_reply_ignored_bot_message', {
          threadId,
          messageId: msg.message_id,
          senderId
      });
      return;
  }

  // 话题根消息的 message_id 通常等于 message_thread_id，不可复制，也不是管理员回信
  if (
      threadId &&
      Number(msg.message_id) === Number(threadId) &&
      !(text && text.startsWith("/"))
  ) {
      Logger.debug('admin_reply_ignored_topic_root', {
          threadId,
          messageId: msg.message_id
      });
      return;
  }

  // 仅允许管理员在群内操作与回信，防止任意群成员向用户私聊注入消息
  if (!senderId || !(await isAdminUser(env, senderId))) {
      Logger.warn('admin_reply_rejected_not_admin', { senderId, threadId });
      return;
  }

  if (parseAdminCommand(text)?.command === "setupcommands") {
      const res = await ensureBotCommandsRegistered(env, { force: true });
      await tgCall(env, "sendMessage", withMessageThreadId({
          chat_id: env.SUPERGROUP_ID,
          text: res.ok
              ? "✅ **命令菜单已刷新**\n\n请在本群话题里输入 `/`，应弹出管理员指令列表。\n若仍没有：确认机器人是群管理员，并完全退出再打开 Telegram。"
              : `❌ 命令菜单注册失败: ${res.description || "unknown"}`,
          parse_mode: "Markdown"
      }, threadId));
      return;
  }

  // 【修复】允许在任何话题执行 /cleanup 命令
  if (parseAdminCommand(text)?.command === "cleanup") {
      // /cleanup 可能处理较久，使用 waitUntil 防止 webhook 请求超时导致“卡住”
      ctx.waitUntil(handleCleanupCommand(threadId, env));
      return;
  }

  // 清理长期无人回复话题：发一次命令，自动分批清完（限流会等待后续跑）
  if (parseAdminCommand(text)?.command === "cleanstale") {
      ctx.waitUntil((async () => {
          await tgCall(env, "sendMessage", withMessageThreadId({
              chat_id: env.SUPERGROUP_ID,
              text: "🧹 **开始全量清理长期未回复话题**\n会自动分批执行；遇限流会等待后继续，直到清完。",
              parse_mode: "Markdown"
          }, threadId));
          await runStaleCleanupChain(env, ctx, {
              threadId,
              workerUrl,
              round: 1,
              totalCleaned: 0,
              totalTgDeleted: 0,
              quiet: false
          });
      })());
      return;
  }

  // 优先通过 thread 映射快速反查用户，缺失时再降级全量扫描
  const parsed = parseAdminCommand(text);
  const command = parsed?.command;
  const commandArgs = parsed?.args || "";

  // /unban 可在任意话题或 General 使用：/unban、/unban <UID>、回复用户消息后 /unban
  if (command === "unban") {
      const targetUserId = await resolveCommandTargetUserId(msg, env, threadId, commandArgs);
      if (!targetUserId) {
          await sendAdminFeedback(env, threadId,
              "❌ 无法识别要解封的用户。\n\n用法：\n• 在用户话题内发送 `/unban`\n• `/unban 123456789`（Telegram UID）\n• 回复该用户的一条消息后发送 `/unban`");
          return;
      }
      await env.TOPIC_MAP.delete(`banned:${targetUserId}`);
      await sendAdminFeedback(env, threadId,
          `✅ **已解封用户** \`${targetUserId}\`\n\n用户再次私聊时将重新创建话题，消息会正常转发到本群。`);
      return;
  }

  const userId = await resolveThreadUserId(env, threadId);

  // 如果找不到用户，说明可能是在普通话题，或者数据丢失，直接返回
  if (!userId) {
      if (command === "ban" && commandArgs) {
          const targetUserId = await resolveCommandTargetUserId(msg, env, threadId, commandArgs);
          if (targetUserId) {
              await banUserAndDeleteTopic(env, targetUserId, null);
              await sendAdminFeedback(env, threadId,
                  `🚫 **已封禁用户** \`${targetUserId}\`（话题已删除）\n\n用户仍可发消息，但不会再转发到本群。`);
              return;
          }
      }
      Logger.warn('admin_reply_user_not_found', { threadId, senderId, textPreview: text.slice(0, 30) });
      return;
  }

  // --- 指令区域 ---

  if (command === "deletetopic") {
      const userKey = `user:${userId}`;
      const userRec = await safeGetJSON(env, userKey, null);
      await sendAdminFeedback(env, threadId, "🗑 **话题即将删除...**");
      await deleteUserTopicRecord(env, {
          userId,
          userKey,
          threadId,
          title: userRec?.title
      });
      await sendAdminFeedback(env, null,
          `🗑 **已删除话题**（UID: \`${userId}\`）\n\n用户未被封禁，再次私聊将创建新话题。`);
      return;
  }

  if (command === "ban") {
      await banUserAndDeleteTopic(env, userId, threadId);
      await sendAdminFeedback(env, null,
          `🚫 **已封禁用户** \`${userId}\`（话题已删除）\n\n用户仍可发消息，但不会再转发到本群。`);
      return;
  }

  if (command === "close") {
      const key = `user:${userId}`;
      let rec = await safeGetJSON(env, key, null);
      if (rec) {
          rec.closed = true;
          await env.TOPIC_MAP.put(key, JSON.stringify(rec));
          await tgCall(env, "closeForumTopic", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId });
          await sendAdminFeedback(env, threadId, "🚫 **对话已强制关闭**");
      }
      return;
  }

  if (command === "open") {
      const key = `user:${userId}`;
      let rec = await safeGetJSON(env, key, null);
      if (rec) {
          rec.closed = false;
          await env.TOPIC_MAP.put(key, JSON.stringify(rec));
          await tgCall(env, "reopenForumTopic", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId });
          await sendAdminFeedback(env, threadId, "✅ **对话已恢复**");
      }
      return;
  }

  if (command === "rename") {
      if (!commandArgs) {
          await sendAdminFeedback(env, threadId, "❌ 用法：`/rename 新标题`");
          return;
      }
      const newTitle = commandArgs.slice(0, CONFIG.MAX_TITLE_LENGTH);
      const res = await tgCall(env, "editForumTopic", {
          chat_id: env.SUPERGROUP_ID,
          message_thread_id: threadId,
          name: newTitle
      });
      if (res.ok) {
          const key = `user:${userId}`;
          const rec = await safeGetJSON(env, key, null);
          if (rec) {
              rec.title = newTitle;
              await env.TOPIC_MAP.put(key, JSON.stringify(rec));
          }
          await sendAdminFeedback(env, threadId, `✅ **话题已重命名为：** ${newTitle}`);
      } else {
          await sendAdminFeedback(env, threadId, `❌ 重命名失败: ${res.description || "unknown"}`);
      }
      return;
  }

  if (command === "reset") {
      await env.TOPIC_MAP.delete(`verified:${userId}`);
      await sendAdminFeedback(env, threadId, "🔄 **验证重置**");
      return;
  }

  if (command === "trust") {
      await env.TOPIC_MAP.put(`verified:${userId}`, "trusted");
      await env.TOPIC_MAP.delete(`needs_verify:${userId}`);
      await markTopicHasDialogue(env, userId);
      await sendAdminFeedback(env, threadId, "🌟 **已设置永久信任**");
      return;
  }

  if (command === "info") {
      const userKey = `user:${userId}`;
      const userRec = await safeGetJSON(env, userKey, null);
      const verifyStatus = await env.TOPIC_MAP.get(`verified:${userId}`);
      const banStatus = await env.TOPIC_MAP.get(`banned:${userId}`);
      const dialogueStatus = userRec?.has_dialogue
          ? "✅ 已有对话（不会自动删除）"
          : (userRec?.unreplied_since
              ? `⏳ 等待回复中（自 ${new Date(Number(userRec.unreplied_since) + 8 * 3600 * 1000).toISOString().slice(0, 10)} 起，满5个工作日未回复将自动清理）`
              : "📭 尚未开始未回复计时");

      const info = `👤 **用户信息**\nUID: \`${userId}\`\nTopic ID: \`${threadId}\`\n话题标题: ${userRec?.title || "未知"}\n验证状态: ${verifyStatus ? (verifyStatus === 'trusted' ? '🌟 永久信任' : '✅ 已验证') : '❌ 未验证'}\n封禁状态: ${banStatus ? '🚫 已封禁（消息静默丢弃，话题已删）' : '✅ 正常'}\n对话状态: ${dialogueStatus}\nLink: [点击私聊](tg://user?id=${userId})`;
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: info, parse_mode: "Markdown" });
      return;
  }

  // 转发管理员消息给用户（视为已有对话，后续不再自动删除该话题）
  await markTopicHasDialogue(env, userId);

  if (msg.media_group_id) {
    await handleMediaGroup(msg, env, ctx, { direction: "t2p", targetChat: userId, threadId: undefined });
    return;
  }

  const delivered = await deliverAdminMessageToUser(env, msg, userId);
  if (!delivered.ok) {
      Logger.error('admin_deliver_to_user_failed', delivered.description, {
          userId,
          threadId,
          messageId: msg.message_id,
          via: delivered.via
      });
      await tgCall(env, "sendMessage", {
          chat_id: env.SUPERGROUP_ID,
          message_thread_id: threadId,
          text: `⚠️ 回信发送失败: ${delivered.description || "unknown"}`
      });
  }
}

/** 管理员消息送达用户：优先 copy，失败则按类型降级重发 */
async function deliverAdminMessageToUser(env, msg, userId) {
    const replyToPrivateMessageId = await resolvePrivateReplyTarget(env, userId, msg);
    const copyRes = await tgCall(env, "copyMessage", {
        chat_id: userId,
        from_chat_id: env.SUPERGROUP_ID,
        message_id: msg.message_id,
        ...(replyToPrivateMessageId ? { reply_to_message_id: replyToPrivateMessageId } : {})
    });
    if (copyRes.ok) {
        if (copyRes.result?.message_id) {
            await saveMessageLink(env, {
                userId,
                privateMessageId: copyRes.result.message_id,
                topicMessageId: msg.message_id
            });
        }
        return { ok: true, via: "copyMessage" };
    }

    const desc = normalizeTgDescription(copyRes.description);
    Logger.warn('admin_copy_fallback', {
        userId,
        messageId: msg.message_id,
        description: copyRes.description
    });

    // 文本
    if (msg.text) {
        const res = await tgCall(env, "sendMessage", {
            chat_id: userId,
            text: msg.text,
            ...(replyToPrivateMessageId ? { reply_to_message_id: replyToPrivateMessageId } : {})
        });
        if (res.ok && res.result?.message_id) {
            await saveMessageLink(env, {
                userId,
                privateMessageId: res.result.message_id,
                topicMessageId: msg.message_id
            });
        }
        return { ok: res.ok, via: "sendMessage", description: res.description || copyRes.description };
    }

    // 图片
    if (msg.photo && msg.photo.length > 0) {
        const res = await tgCall(env, "sendPhoto", {
            chat_id: userId,
            photo: msg.photo[msg.photo.length - 1].file_id,
            caption: msg.caption || "",
            ...(replyToPrivateMessageId ? { reply_to_message_id: replyToPrivateMessageId } : {})
        });
        if (res.ok && res.result?.message_id) {
            await saveMessageLink(env, {
                userId,
                privateMessageId: res.result.message_id,
                topicMessageId: msg.message_id
            });
        }
        return { ok: res.ok, via: "sendPhoto", description: res.description || copyRes.description };
    }

    // 其他常见媒体
    const mediaMap = [
        ["document", "sendDocument", "document"],
        ["video", "sendVideo", "video"],
        ["animation", "sendAnimation", "animation"],
        ["audio", "sendAudio", "audio"],
        ["voice", "sendVoice", "voice"],
        ["sticker", "sendSticker", "sticker"]
    ];
    for (const [field, method, bodyKey] of mediaMap) {
        if (!msg[field]) continue;
        const body = { chat_id: userId, [bodyKey]: msg[field].file_id };
        if (msg.caption && method !== "sendSticker") body.caption = msg.caption;
        if (replyToPrivateMessageId) body.reply_to_message_id = replyToPrivateMessageId;
        const res = await tgCall(env, method, body);
        if (res.ok && res.result?.message_id) {
            await saveMessageLink(env, {
                userId,
                privateMessageId: res.result.message_id,
                topicMessageId: msg.message_id
            });
        }
        return { ok: res.ok, via: method, description: res.description || copyRes.description };
    }

    // 仍失败（多为服务消息/受保护内容）
    if (desc.includes("can't be copied") || desc.includes("message to copy not found")) {
        return {
            ok: false,
            via: "none",
            description: "该消息无法转发给用户（可能是系统消息或受保护内容），请直接输入文字重试"
        };
    }
    return { ok: false, via: "copyMessage", description: copyRes.description };
}

// ---------------- 验证模块 (纯本地) ----------------

async function sendVerificationChallenge(userId, env, pendingMsgId) {
    // 【修复 #1】检查是否已有进行中的验证
    const existingChallenge = await env.TOPIC_MAP.get(`user_challenge:${userId}`);
    if (existingChallenge) {
        // 有正在进行的验证：仅将新消息加入待发送队列，避免重复下发题目/触发验证限速
        const chalKey = `chal:${existingChallenge}`;
        const state = await safeGetJSON(env, chalKey, null);

        // KV 可能存在不一致/过期：自愈清理后重新下发
        if (!state || state.userId !== userId) {
            await env.TOPIC_MAP.delete(`user_challenge:${userId}`);
        } else {
            if (pendingMsgId) {
                let pendingIds = [];
                if (Array.isArray(state.pending_ids)) {
                    pendingIds = state.pending_ids.slice();
                } else if (state.pending) {
                    pendingIds = [state.pending];
                }

                if (!pendingIds.includes(pendingMsgId)) {
                    pendingIds.push(pendingMsgId);
                    if (pendingIds.length > CONFIG.PENDING_MAX_MESSAGES) {
                        pendingIds = pendingIds.slice(pendingIds.length - CONFIG.PENDING_MAX_MESSAGES);
                    }
                    state.pending_ids = pendingIds;
                    delete state.pending;
                    await env.TOPIC_MAP.put(chalKey, JSON.stringify(state), { expirationTtl: CONFIG.VERIFY_EXPIRE_SECONDS });
                }
            }
            Logger.debug('verification_duplicate_skipped', { userId, verifyId: existingChallenge, hasPending: !!pendingMsgId });
            return;
        }
    }

    // 验证请求速率限制：仅在需要创建新挑战时检查
    const verifyLimit = await checkRateLimit(userId, env, 'verify', CONFIG.RATE_LIMIT_VERIFY, 300);
    if (!verifyLimit.allowed) {
        await tgCall(env, "sendMessage", {
            chat_id: userId,
            text: "⚠️ 验证请求过于频繁，请5分钟后再试。"
        });
        return;
    }

    // 【修复 #9】使用加密安全的随机数
    const q = LOCAL_QUESTIONS[secureRandomInt(0, LOCAL_QUESTIONS.length)];
    const challenge = {
        question: q.question,
        correct: q.correct_answer,
        options: shuffleArray([...q.incorrect_answers, q.correct_answer])
    };

    // 【修复 #9】使用加密安全的ID生成
    const verifyId = secureRandomId(CONFIG.VERIFY_ID_LENGTH);

    // 【修复 #6】使用答案索引而非文本，避免截断问题
    const answerIndex = challenge.options.indexOf(challenge.correct);

    const state = {
        answerIndex: answerIndex,      // 存储索引
        options: challenge.options,     // 存储完整选项列表
        pending_ids: pendingMsgId ? [pendingMsgId] : [],
        userId: userId                  // 添加用户ID验证
    };

    await env.TOPIC_MAP.put(`chal:${verifyId}`, JSON.stringify(state), { expirationTtl: CONFIG.VERIFY_EXPIRE_SECONDS });

    // 【修复 #1】标记用户正在验证中
    await env.TOPIC_MAP.put(`user_challenge:${userId}`, verifyId, { expirationTtl: CONFIG.VERIFY_EXPIRE_SECONDS });

    Logger.info('verification_sent', {
        userId,
        verifyId,
        question: q.question,
        pendingCount: state.pending_ids.length
    });

    // 【修复 #6】按钮使用索引而非文本
    const buttons = challenge.options.map((opt, idx) => ({
        text: opt,
        callback_data: `verify:${verifyId}:${idx}`  // 使用索引
    }));

    const keyboard = [];
    for (let i = 0; i < buttons.length; i += CONFIG.BUTTON_COLUMNS) {
        keyboard.push(buttons.slice(i, i + CONFIG.BUTTON_COLUMNS));
    }

    await tgCall(env, "sendMessage", {
        chat_id: userId,
        text: `🛡️ **人机验证**\n\n${challenge.question}\n\n请点击下方按钮回答 (回答正确后将自动发送您刚才的消息)。`,
        parse_mode: "Markdown",
        reply_markup: { inline_keyboard: keyboard }
    });
}

async function handleCallbackQuery(query, env, ctx) {
    try {
        const data = query.data;
        if (!data.startsWith("verify:")) return;

        const parts = data.split(":");
        if (parts.length !== 3) return;

        const verifyId = parts[1];
        const selectedIndex = parseInt(parts[2]);  // 【修复 #6】用户选择的索引
        const userId = query.from.id;

        const stateStr = await env.TOPIC_MAP.get(`chal:${verifyId}`);
        if (!stateStr) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 验证已过期，请重发消息",
                show_alert: true
            });
            return;
        }

        let state;
        try {
            state = JSON.parse(stateStr);
        } catch(e) {
             await tgCall(env, "answerCallbackQuery", {
                 callback_query_id: query.id,
                 text: "❌ 数据错误",
                 show_alert: true
             });
             return;
        }

        // 【修复 #1】验证用户ID匹配
        if (state.userId && state.userId !== userId) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 无效的验证",
                show_alert: true
            });
            return;
        }

        // 【修复 #6】验证索引有效性
        if (isNaN(selectedIndex) || selectedIndex < 0 || selectedIndex >= state.options.length) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 无效选项",
                show_alert: true
            });
            return;
        }

        if (selectedIndex === state.answerIndex) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "✅ 验证通过"
            });

            Logger.info('verification_passed', {
                userId,
                verifyId,
                selectedOption: state.options[selectedIndex]
            });

            // 30天有效期 - 使用配置常量
            await env.TOPIC_MAP.put(`verified:${userId}`, "1", { expirationTtl: CONFIG.VERIFIED_EXPIRE_SECONDS });
            await env.TOPIC_MAP.delete(`needs_verify:${userId}`);

            // 【修复 #1】清理所有相关挑战
            await env.TOPIC_MAP.delete(`chal:${verifyId}`);
            await env.TOPIC_MAP.delete(`user_challenge:${userId}`);

            await tgCall(env, "editMessageText", {
                chat_id: userId,
                message_id: query.message.message_id,
                text: "✅ **验证成功**\n\n您现在可以自由对话了。",
                parse_mode: "Markdown"
            });

            const hasPending = (Array.isArray(state.pending_ids) && state.pending_ids.length > 0) || !!state.pending;
            if (hasPending) {
                try {
                    let pendingIds = [];
                    if (Array.isArray(state.pending_ids)) {
                        pendingIds = state.pending_ids.slice();
                    } else if (state.pending) {
                        pendingIds = [state.pending];
                    }

                    // 限制一次性转发量，避免用户恶意堆积导致执行超时
                    if (pendingIds.length > CONFIG.PENDING_MAX_MESSAGES) {
                        pendingIds = pendingIds.slice(pendingIds.length - CONFIG.PENDING_MAX_MESSAGES);
                    }

                    let forwardedCount = 0;
                    for (const pendingId of pendingIds) {
                        if (!pendingId) continue;
                        const forwardedKey = `forwarded:${userId}:${pendingId}`;
                        const alreadyForwarded = await env.TOPIC_MAP.get(forwardedKey);
                        if (alreadyForwarded) {
                            Logger.info('message_forward_duplicate_skipped', { userId, messageId: pendingId });
                            continue;
                        }

                        const fakeMsg = {
                            message_id: pendingId,
                            chat: { id: userId, type: "private" },
                            from: query.from,
                            date: query.message?.date
                        };

                        const fwd = await forwardToTopic(fakeMsg, userId, `user:${userId}`, env, ctx);
                        if (!fwd || !fwd.ok) {
                            Logger.warn('pending_forward_not_delivered', {
                                userId,
                                messageId: pendingId,
                                reason: fwd?.reason
                            });
                            continue;
                        }
                        await env.TOPIC_MAP.put(forwardedKey, "1", { expirationTtl: 3600 });
                        forwardedCount++;
                    }

                    if (forwardedCount > 0) {
                        await tgCall(env, "sendMessage", {
                            chat_id: userId,
                            text: `📩 刚才的 ${forwardedCount} 条消息已帮您送达。`
                        });
                    }
                } catch (e) {
                    Logger.error('pending_message_forward_failed', e, { userId });
                    await tgCall(env, "sendMessage", {
                        chat_id: userId,
                        text: "⚠️ 自动发送失败，请重新发送您的消息。"
                    });
                }
            }
        } else {
            Logger.info('verification_failed', {
                userId,
                verifyId,
                selectedIndex,
                correctIndex: state.answerIndex
            });

            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 答案错误",
                show_alert: true
            });
        }
    } catch (e) {
        Logger.error('callback_query_error', e, {
            userId: query.from?.id,
            callbackData: query.data
        });
        await tgCall(env, "answerCallbackQuery", {
            callback_query_id: query.id,
            text: `⚠️ 系统错误，请重试`,
            show_alert: true
        });
    }
}

// ---------------- 辅助函数 ----------------

/**
 * 【修复 #8】批量清理命令处理函数（优化并发性能）
 *
 * 功能说明：
 * 1. 检查所有用户的话题记录
 * 2. 找出话题ID已不存在（被删除）的用户
 * 3. 删除这些用户的KV存储记录和验证状态
 * 4. 让他们下次发消息时重新验证并创建新话题
 *
 * 使用场景：
 * - 管理员手动删除了多个用户话题后
 * - 需要批量重置这些用户的状态
 *
 * @param {number} threadId - 当前话题ID（通常在General话题中调用）
 * @param {object} env - 环境变量对象
 */
async function handleCleanupCommand(threadId, env) {
    const lockKey = "cleanup:lock";
    const locked = await env.TOPIC_MAP.get(lockKey);
    if (locked) {
        await tgCall(env, "sendMessage", withMessageThreadId({
            chat_id: env.SUPERGROUP_ID,
            text: "⏳ **已有清理任务正在运行，请稍后再试。**",
            parse_mode: "Markdown"
        }, threadId));
        return;
    }

    await env.TOPIC_MAP.put(lockKey, "1", { expirationTtl: CONFIG.CLEANUP_LOCK_TTL_SECONDS });

    // 发送处理中的消息
    await tgCall(env, "sendMessage", withMessageThreadId({
        chat_id: env.SUPERGROUP_ID,
        text: "🔄 **正在扫描需要清理的用户...**",
        parse_mode: "Markdown"
    }, threadId));

    let cleanedCount = 0;
    let errorCount = 0;
    const cleanedUsers = [];
    let scannedCount = 0;

    try {
        // 逐页扫描，避免一次性拉取全部 keys 导致超时/内存膨胀
        let cursor = undefined;
        do {
            const result = await env.TOPIC_MAP.list({ prefix: "user:", cursor });
            const names = (result.keys || []).map(k => k.name);
            scannedCount += names.length;

            // 批量并发处理（限制并发数）
            for (let i = 0; i < names.length; i += CONFIG.CLEANUP_BATCH_SIZE) {
                const batch = names.slice(i, i + CONFIG.CLEANUP_BATCH_SIZE);

                const results = await Promise.allSettled(
                    batch.map(async (name) => {
                        const rec = await safeGetJSON(env, name, null);
                    if (!rec || !rec.thread_id) return null;

                    const userId = name.slice(5);
                    const topicThreadId = rec.thread_id;

                    // 检测话题是否存在：尝试向话题发送测试消息
                    const probe = await probeForumThread(env, topicThreadId, {
                        userId,
                        reason: "cleanup_check",
                        doubleCheckOnMissingThreadId: false
                    });

                    // cleanup 要求更保守：仅在明确缺失/重定向时清理，避免误删有效记录
                    if (probe.status === "redirected" || probe.status === "missing") {
                            await env.TOPIC_MAP.delete(name);
                            await env.TOPIC_MAP.delete(`verified:${userId}`);
                            await env.TOPIC_MAP.delete(`thread:${topicThreadId}`);

                            return {
                                userId,
                                threadId: topicThreadId,
                                title: rec.title || "未知"
                            };
                    } else if (probe.status === "probe_invalid") {
                        Logger.warn('cleanup_probe_invalid_message', {
                            userId,
                            threadId: topicThreadId,
                            errorDescription: probe.description
                        });
                    } else if (probe.status === "unknown_error") {
                        Logger.warn('cleanup_probe_failed_unknown', {
                            userId,
                            threadId: topicThreadId,
                            errorDescription: probe.description
                        });
                    } else if (probe.status === "missing_thread_id") {
                        Logger.warn('cleanup_probe_missing_thread_id', { userId, threadId: topicThreadId });
                    }

                    return null;
                })
            );

            // 处理结果
            results.forEach(result => {
                if (result.status === 'fulfilled' && result.value) {
                    cleanedCount++;
                    cleanedUsers.push(result.value);
                    Logger.info('cleanup_user', {
                        userId: result.value.userId,
                        threadId: result.value.threadId
                    });
                } else if (result.status === 'rejected') {
                    errorCount++;
                    Logger.error('cleanup_batch_error', result.reason);
                }
            });

                // 防止速率限制
                if (i + CONFIG.CLEANUP_BATCH_SIZE < names.length) {
                    await new Promise(r => setTimeout(r, 600));
                }
            }

            cursor = result.list_complete ? undefined : result.cursor;

            // 在分页之间让出时间片，降低单次执行压力
            if (cursor) {
                await new Promise(r => setTimeout(r, 200));
            }
        } while (cursor);

        // 生成并发送清理报告
        let reportText = `✅ **清理完成**\n\n`;
        reportText += `📊 **统计信息**\n`;
        reportText += `- 扫描用户数: ${scannedCount}\n`;
        reportText += `- 已清理用户数: ${cleanedCount}\n`;
        reportText += `- 错误数: ${errorCount}\n\n`;

        if (cleanedCount > 0) {
            reportText += `🗑️ **已清理的用户** (话题已删除):\n`;
            for (const user of cleanedUsers.slice(0, CONFIG.MAX_CLEANUP_DISPLAY)) {
                reportText += `- UID: \`${user.userId}\` | 话题: ${user.title}\n`;
            }
            if (cleanedUsers.length > CONFIG.MAX_CLEANUP_DISPLAY) {
                reportText += `\n...(还有 ${cleanedUsers.length - CONFIG.MAX_CLEANUP_DISPLAY} 个用户)\n`;
            }
            reportText += `\n💡 这些用户下次发消息时将重新进行人机验证并创建新话题。`;
        } else {
            reportText += `✨ 没有发现需要清理的用户记录。`;
        }

        Logger.info('cleanup_completed', {
            cleanedCount,
            errorCount,
            totalUsers: scannedCount
        });

        await tgCall(env, "sendMessage", withMessageThreadId({
            chat_id: env.SUPERGROUP_ID,
            text: reportText,
            parse_mode: "Markdown"
        }, threadId));

    } catch (e) {
        Logger.error('cleanup_failed', e, { threadId });
        await tgCall(env, "sendMessage", withMessageThreadId({
            chat_id: env.SUPERGROUP_ID,
            text: `❌ **清理过程出错**\n\n错误信息: \`${e.message}\``,
            parse_mode: "Markdown"
        }, threadId));
    } finally {
        await env.TOPIC_MAP.delete(lockKey);
    }
}

// ---------------- 其他辅助函数 ----------------

// 为话题建立 thread->user 映射，避免管理员命令时全量 KV 反查
async function createTopic(from, key, env, userId) {
    const title = buildTopicTitle(from);
    if (!env.SUPERGROUP_ID.toString().startsWith("-100")) throw new Error("SUPERGROUP_ID必须以-100开头");
    const res = await tgCall(env, "createForumTopic", { chat_id: env.SUPERGROUP_ID, name: title });
    if (!res.ok) throw new Error(`创建话题失败: ${res.description}`);
    const rec = {
        thread_id: res.result.message_thread_id,
        title,
        closed: false,
        // 新话题参与“长期未回复自动清理”；已有对话后永不自动删除
        track_stale: true,
        has_dialogue: false,
        unreplied_since: null,
        created_at: Date.now()
    };
    await env.TOPIC_MAP.put(key, JSON.stringify(rec));
    if (userId) {
        await env.TOPIC_MAP.put(`thread:${rec.thread_id}`, String(userId));
    }
    // 新建话题先标记健康，避免紧接着的探测因 Telegram 偶发缺字段而误删
    threadHealthCache.set(rec.thread_id, { ts: Date.now(), ok: true });
    await env.TOPIC_MAP.put(
        `thread_ok:${rec.thread_id}`,
        "1",
        { expirationTtl: Math.ceil(CONFIG.THREAD_HEALTH_TTL_MS / 1000) }
    );
    return rec;
}

// 【修复 #2】更新话题状态 - 修复异步操作未等待
async function updateThreadStatus(threadId, isClosed, env) {
    try {
        const mappedUser = await env.TOPIC_MAP.get(`thread:${threadId}`);
        if (mappedUser) {
            const userKey = `user:${mappedUser}`;
            const rec = await safeGetJSON(env, userKey, null);
            if (rec && Number(rec.thread_id) === Number(threadId)) {
                rec.closed = isClosed;
                await env.TOPIC_MAP.put(userKey, JSON.stringify(rec));
                Logger.info('thread_status_updated', { threadId, isClosed, updatedCount: 1 });
                return;
            }

            // 映射失效：清理后降级全量扫描
            await env.TOPIC_MAP.delete(`thread:${threadId}`);
        }

        const allKeys = await getAllKeys(env, "user:");
        const updates = [];

        for (const { name } of allKeys) {
            const rec = await safeGetJSON(env, name, null);
            if (rec && Number(rec.thread_id) === Number(threadId)) {
                rec.closed = isClosed;
                updates.push(env.TOPIC_MAP.put(name, JSON.stringify(rec)));
            }
        }

        await Promise.all(updates);
        Logger.info('thread_status_updated', { threadId, isClosed, updatedCount: updates.length });
    } catch (e) {
        Logger.error('thread_status_update_failed', e, { threadId, isClosed });
        throw e;
    }
}

// 改进的话题标题构建（清理特殊字符）
function buildTopicTitle(from) {
  const firstName = (from.first_name || "").trim().substring(0, CONFIG.MAX_NAME_LENGTH);
  const lastName = (from.last_name || "").trim().substring(0, CONFIG.MAX_NAME_LENGTH);

  // 清理 username
  let username = "";
  if (from.username) {
      username = from.username
          .replace(/[^\w]/g, '')  // 只保留字母数字下划线
          .substring(0, 20);
  }

  // 移除控制字符和换行符
  const cleanName = (firstName + " " + lastName)
      .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  const name = cleanName || "User";
  const usernameStr = username ? ` @${username}` : "";

  // Telegram 话题标题最大长度为 128 字符
  const title = (name + usernameStr).substring(0, CONFIG.MAX_TITLE_LENGTH);

  return title;
}

// 改进的 Telegram API 调用（添加超时和 HTTPS 强制）
async function tgCall(env, method, body, timeout = CONFIG.API_TIMEOUT_MS) {
  let base = env.API_BASE || "https://api.telegram.org";

  // 【修复 #20】强制 HTTPS
  if (base.startsWith("http://")) {
      Logger.warn('api_http_upgraded', { originalBase: base });
      base = base.replace("http://", "https://");
  }

  // 验证 URL 格式
  try {
      new URL(`${base}/test`);
  } catch (e) {
      Logger.error('api_base_invalid', e, { base });
      base = "https://api.telegram.org";
  }

  // 【修复 #13】添加超时控制
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
      const resp = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!resp.ok && resp.status >= 500) {
          Logger.warn('telegram_api_server_error', {
              method,
              status: resp.status
          });
      }

      const result = await resp.json();

      // 记录速率限制与失败，便于排障（成功路径不刷屏）
      if (!result.ok) {
          const desc = result.description || "";
          if (desc.includes('Too Many Requests')) {
              const retryAfter = result.parameters?.retry_after || 5;
              Logger.warn('telegram_api_rate_limit', { method, retryAfter });
          } else {
              Logger.warn('telegram_api_not_ok', {
                  method,
                  description: desc,
                  errorCode: result.error_code
              });
          }
      }

      return result;
  } catch (e) {
      clearTimeout(timeoutId);

      if (e.name === 'AbortError') {
          Logger.error('telegram_api_timeout', e, { method, timeout });
          return { ok: false, description: 'Request timeout' };
      }

      Logger.error('telegram_api_failed', e, { method });
      throw e;
  }
}

async function handleMediaGroup(msg, env, ctx, { direction, targetChat, threadId }) {
    const groupId = msg.media_group_id;
    const key = `mg:${direction}:${groupId}`;
    const item = extractMedia(msg);
    if (!item) {
        await tgCall(env, "copyMessage", withMessageThreadId({
            chat_id: targetChat,
            from_chat_id: msg.chat.id,
            message_id: msg.message_id
        }, threadId));
        return;
    }
    let rec = await safeGetJSON(env, key, null);
    if (!rec) rec = { direction, targetChat, threadId: (threadId === null ? undefined : threadId), items: [], last_ts: Date.now() };
    rec.items.push({ ...item, msg_id: msg.message_id });
    rec.last_ts = Date.now();
    await env.TOPIC_MAP.put(key, JSON.stringify(rec), { expirationTtl: CONFIG.MEDIA_GROUP_EXPIRE_SECONDS });
    ctx.waitUntil(delaySend(env, key, rec.last_ts));
}

// 【修复 #15, #19】改进的媒体提取（支持更多类型，不修改原数组）
function extractMedia(msg) {
    // 图片
    if (msg.photo && msg.photo.length > 0) {
        const highestResolution = msg.photo[msg.photo.length - 1];  // 不使用 pop()
        return {
            type: "photo",
            id: highestResolution.file_id,
            cap: msg.caption || ""
        };
    }

    // 视频
    if (msg.video) {
        return {
            type: "video",
            id: msg.video.file_id,
            cap: msg.caption || ""
        };
    }

    // 文档
    if (msg.document) {
        return {
            type: "document",
            id: msg.document.file_id,
            cap: msg.caption || ""
        };
    }

    // 音频
    if (msg.audio) {
        return {
            type: "audio",
            id: msg.audio.file_id,
            cap: msg.caption || ""
        };
    }

    // 动图
    if (msg.animation) {
        return {
            type: "animation",
            id: msg.animation.file_id,
            cap: msg.caption || ""
        };
    }

    // 语音和视频消息不支持 media group
    return null;
}

// 【修复 #21】实现媒体组清理
async function flushExpiredMediaGroups(env, now) {
    try {
        const prefix = "mg:";
        const allKeys = await getAllKeys(env, prefix);
        let deletedCount = 0;

        for (const { name } of allKeys) {
            const rec = await safeGetJSON(env, name, null);
            if (rec && rec.last_ts && (now - rec.last_ts > 300000)) { // 超过 5 分钟
                await env.TOPIC_MAP.delete(name);
                deletedCount++;
            }
        }

        if (deletedCount > 0) {
            Logger.info('media_groups_cleaned', { deletedCount });
        }
    } catch (e) {
        Logger.error('media_group_cleanup_failed', e);
    }
}

// 【修复 #12, #28】改进媒体组延迟发送
async function delaySend(env, key, ts) {
    await new Promise(r => setTimeout(r, CONFIG.MEDIA_GROUP_DELAY_MS));

    const rec = await safeGetJSON(env, key, null);

    if (rec && rec.last_ts === ts) {
        // 验证媒体数组
        if (!rec.items || rec.items.length === 0) {
            Logger.warn('media_group_empty', { key });
            await env.TOPIC_MAP.delete(key);
            return;
        }

        const media = rec.items.map((it, i) => {
            if (!it.type || !it.id) {
                Logger.warn('media_group_invalid_item', { key, item: it });
                return null;
            }
            // 【修复 #28】限制 caption 长度
            const caption = i === 0 ? (it.cap || "").substring(0, 1024) : "";
            return { 
                type: it.type,
                media: it.id,
                caption
            };
        }).filter(Boolean);  // 过滤掉无效项

        if (media.length > 0) {
            try {
                const result = await tgCall(env, "sendMediaGroup", withMessageThreadId({
                    chat_id: rec.targetChat,
                    media
                }, rec.threadId));

                if (!result.ok) {
                    Logger.error('media_group_send_failed', result.description, {
                        key,
                        mediaCount: media.length
                    });
                } else {
                    Logger.info('media_group_sent', {
                        key,
                        mediaCount: media.length,
                        targetChat: rec.targetChat
                    });
                }
            } catch (e) {
                Logger.error('media_group_send_exception', e, { key });
            }
        }

        await env.TOPIC_MAP.delete(key);
    }
}
