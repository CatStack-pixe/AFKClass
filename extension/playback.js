// ==UserScript==
// @name         学习通 · 自动播放下一节
// @namespace    auto-lesson
// @version      1.9.9
// @description  在目标站点的学习页面上，依次自动播完视频/音频任务点，播完后推进到下一个任务点
// @author       auto-lesson
// @match        https://mooc1.xuexitong.com/mycourse/*
// @updateURL    https://raw.githubusercontent.com/875778261/xuexitong-auto-play/main/src/xuexitong-auto-next.user.js
// @downloadURL  https://raw.githubusercontent.com/875778261/xuexitong-auto-play/main/src/xuexitong-auto-next.user.js
// @grant        none
// @noframes
// @run-at       document-idle
// ==/UserScript==

// 行为边界见 docs/adr/0002（只做如实完播后的推进）、docs/adr/0005 与 0007（脚本播不了的任务点一律跳过）、
// docs/adr/0006（任务点按 jobid 认；只剩资料附件的节点直接推进，不等也不停）、
// 本地续播策略：暂停后持续退避重试，真实播放恢复后清除本轮重试记录；
// docs/adr/0010（章节树跳转；本地核心迭代为前向优先，末尾有界回查已遗漏的未完成节点；
//   平台那张「还有任务点未完成」确认框因此只在章节树不可用的回退路径上才会遇到）、
// docs/adr/0011（「判定完成」早于媒体播完：媒体还在播就不离开本节点，等它 ended；
//   「树说还有未完成、脚本一个未完成的都没看到」先复查一个窗口期，再记录本轮已查并继续找视频）。
// 本地 1.9.4：暂停与卡顿均持续退避重试，正常播放后清除本轮次数。
// 交付与版本号纪律见 docs/adr/0012（@version = 1.<行为轮次>.<补丁>，合入 main 就是「发布」）、
// docs/adr/0013（页面里怎么确认装的是哪一版）：改了行为就要递增 @version，同时改 SCRIPT_VERSION。
// 设计依据见 .scratch/xuexitong-auto-next/spec.md；层级是「节点 → 卡片 → 任务点」，见 CONTEXT.md。
//
// 本文件分三层：
//   决策核心（纯函数） → 站点适配层 → 驱动循环（副作用）
// 适配层是**全站唯一读/写目标站点 DOM 的地方**（状态条只碰它自己创建的节点）；
// 驱动循环只调它的 isStudyPage / observe / progressText / perform / playOnce。
// 决策核心就是测试缝：喂它观察值，断言它返回的动作。用例在 src/tests/。

(function () {
  'use strict'

  // Only the top document owns the playback driver. Content scripts are
  // injected into every frame, while the adapter already traverses the
  // same-origin frames from the top page.
  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    if (window.top !== window || globalThis.__afkPlaybackDriverStarted) return
    globalThis.__afkPlaybackDriverStarted = true
  }

  // ============================================================
  // 版本镜像（与上面元数据块的 @version 必须一致）
  // ============================================================
  // 两处都是手工同步的（仓库没有构建链），由 src/tests/version.test.js 断言。
  // 为什么另挂一条常量、而不去读 GM_info.script.version：见 docs/adr/0013。
  const SCRIPT_VERSION = '1.9.9'

  // ============================================================
  // 参数（唯一调参处）
  // ============================================================
  const C = {
    TICK_MS: 1000,                    // 采样间隔
    ADVANCE_DELAY_MS: 15000,          // 播完之后固定等这么久再推进（spec 的共识第 3 条）
    RESUME_INTERVAL_MS: 5000,         // 新一轮暂停从 5 秒后开始续播
    RESUME_RETRY_MAX_MS: 60000,       // 连续失败时退避封顶，次数不限
    RESUME_CONFIRM_MS: 5000,         // 实际进度持续前进后清零本轮次数
    RESUME_SAMPLE_GAP_MS: 5000,      // 稀疏采样不能证明连续播放
    MEDIA_RECOVERY_DELAY_MS: 45000,  // 持续加载错误时请求正常的同章重开
    STALL_TIMEOUT_MS: 20000,          // currentTime 这么久不前进即开始恢复
    STALL_RETRY_BASE_MS: 5000,        // 卡顿恢复失败后从 5 秒开始退避
    STALL_RETRY_MAX_MS: 60000,        // 同一媒体持续恢复，每次最多等待 60 秒
    STALL_RECOVERY_CONFIRM_MS: 5000,  // 连续看到实际进度才清除恢复账本
    STALL_RECOVERY_SAMPLE_GAP_MS: 5000,// 后台采样间隔过长不能证明连续播放
    UNREADY_TIMEOUT_MS: 30000,        // 已知视频加载宽限；导航/未知结构仍有单独的超时
    EMPTY_CARD_GRACE_MS: 3000,        // 本卡片一个任务点都没有时，先按这么久当「还没渲染出来」
    TREE_READY_GRACE_MS: 10000,       // 章节树还没铺好时先等这么久，仍拿不到才回退到「下一节」
    // 树说本节点还有未完成、脚本却一个未完成的都没看到时，先按这么久复查再决定停不停（ADR 0011）。
    // 刻意**不**复用 ADVANCE_DELAY_MS：那个是「播完等一段」，手册明确允许用户调小到 5 秒，
    // 而这个窗口必须大于平台刷新章节树的往返（实测 3–6 秒）—— 两者共用会把这个修复悄悄调坏。
    TREE_RECHECK_GRACE_MS: 15000,
    TASK_CONFIRMATION_TIMEOUT_MS: 15000,
    ACTION_COOLDOWN_MS: 4000,         // 同类动作的最小重复间隔
    ADVANCE_REPEAT_GUARD_MS: 8000,    // 页面没变化时，不重复点「下一节」
    TASK_POINT_CACHE_MS: 3000,        // 任务点元素的重扫间隔
    NODE_SCAN_MAX_PASSES: 2,          // 每节点初扫一次；计数变化至多再完整复查一次
  }

  const playbackControl = globalThis.__afkPlaybackControl?.create({
    storage: (() => {
      try { return globalThis.sessionStorage } catch (e) { return undefined }
    })(),
    getUrl: () => (typeof location !== 'undefined' ? location.href : ''),
  })

  // ============================================================
  // 动作与停止原因（可枚举 —— 回归测试的主体就是这里每一条）
  // ============================================================
  const ACTION = {
    WAIT: 'wait',
    ACKNOWLEDGE_ENDED_TASK: 'acknowledgeEndedTask',
    START: 'start',                   // 调 media.play()
    AUTO_RESUME: 'autoResume',        // 暂停后持续续播，恢复实际进度后清零
    RECOVER_MEDIA: 'recoverMedia',    // 持续资源错误时请求一次正常的同章重开
    RECOVER_STALLED: 'recoverStalled',// 当前媒体卡住：请求播放，不主动暂停或改时间轴
    OPEN_TASK_POINT: 'openTaskPoint', // 定位到第一个未完成的可播单元（本卡片内找不到就切下一张卡片）
    JUMP_NODE: 'jumpNode',            // 章节树前向优先，到末尾后有界回查
    ADVANCE: 'advance',               // 点「下一节」（只在章节树不可用时）
    CONFIRM_ADVANCE: 'confirmAdvance',// 点确认框里的「下一节」（同上）
    STOP: 'stop',
  }

  const STOP_REASON = {
    TASK_IDENTIFICATION_TIMEOUT: 'taskIdentificationTimeout',
    TASK_CONFIRMATION_UNIDENTIFIED: 'taskConfirmationUnidentified',
    USER_STOPPED: 'userStopped',
    LOGIN_RISK_CONTROL: 'loginRiskControl',
    FACE_CAPTURE_COURSE: 'faceCaptureCourse',
    MEDIA_NOT_FOUND: 'mediaNotFound',        // 也管「跳节点没生效」：那 30 秒内当前节点没变成目标
    TREE_UNFINISHED_NOT_FOUND: 'treeUnfinishedNotFound', // 保留旧枚举兼容；现由有界复查及扫描未完成结果处理
    MEDIA_INCOMPLETE_CONFIRM: 'mediaIncompleteConfirm',
    DIALOG_WITHOUT_UNFINISHED: 'dialogWithoutUnfinished',
    MEDIA_LOAD_FAILED: 'mediaLoadFailed',
    FOCUS_LOST_PAUSE: 'focusLostPause',
    MANUAL_PAUSE: 'manualPause',
    STALLED: 'stalled',
    PLAYBACK_REFUSED: 'playbackRefused',
    COURSE_COMPLETED: 'courseCompleted',
    SCAN_FINISHED_WITH_UNFINISHED: 'scanFinishedWithUnfinished', // 已扫完可检查节点，仍有非视频或未识别任务
    SCAN_FINISHED_UNVERIFIED: 'scanFinishedUnverified', // 树不可用，抵达末尾不足以证明全课完成
  }
  const NAVIGATION_ADVANCE_REASONS = new Set([
    STOP_REASON.COURSE_COMPLETED,
    STOP_REASON.SCAN_FINISHED_WITH_UNFINISHED,
    STOP_REASON.SCAN_FINISHED_UNVERIFIED,
    STOP_REASON.MEDIA_LOAD_FAILED,
    STOP_REASON.MEDIA_NOT_FOUND,
    STOP_REASON.STALLED,
    STOP_REASON.PLAYBACK_REFUSED,
    STOP_REASON.MANUAL_PAUSE,
    STOP_REASON.FOCUS_LOST_PAUSE,
  ])

  // 「等待」和停止原因一样可枚举 —— 状态条上的倒计时就靠它（见 issues/02）。
  // ⚠️ 同款纪律：新增一条就补一条用例；删掉一条就连它的倒计时文案一起删。
  const PENDING = {
    EMPTY_CARD: 'emptyCard',             // 本卡片 0 个任务点，等它渲染出来
    TREE_NOT_READY: 'treeNotReady',      // 章节树还没铺好：等一个窗口期，到点就改用「下一节」
    ADVANCE_DELAY: 'advanceDelay',       // 媒体播完后的固定延迟
    ADVANCE_COOLDOWN: 'advanceCooldown', // 刚推进过，等同类动作的冷却
    UNREADY: 'unready',                  // 等页面交出可播单元，等不到就停下
    MEDIA_LOADING: 'mediaLoading',      // 已知视频尚未加载，持续观察而非终止
    TASK_CONFIRMATION: 'taskConfirmation', // 真实播完后等待平台自己的任务完成标记
    TASK_IDENTIFICATION: 'taskIdentification', // 视频模块尚未提供真实 jobid
    CHAPTER_CONFIRMATION: 'chapterConfirmation', // 目录仍有未解释的媒体任务
    AUTO_RESUME: 'autoResume',           // 当前故障下一次续播，没有次数上限
    STALLED: 'stalled',                  // 在播，但进度不前进
    STALL_RECOVERY: 'stallRecovery',      // 同一媒体的卡顿恢复退避
    TREE_UNFINISHED_MISMATCH: 'treeUnfinishedMismatch', // 树说本节点还有未完成、脚本一个未完成的都没看到：给平台一个复查窗口（ADR 0011）
  }

  const KIND = { VIDEO: 'video', AUDIO: 'audio', PPT: 'ppt', UNKNOWN: 'unknown' }
  const CHAPTER_QUIZ_CARD_LABEL = /^(?:\d+[.、]?)?(?:章节测验|章节测试|章末测验|章末测试|单元测验|单元测试)$/

  // ============================================================
  // 决策核心（纯函数 · 测试缝）
  // ============================================================
  //
  // 观察值 observation —— 适配层能「读」到的一切，不含历史：
  //   {
  //     now: number                      当前时刻（ms）
  //     contextKey?: string              课程/班级上下文；提供且变化时清空本轮记忆
  //     userStopped: boolean             用户是否按了「停止」
  //     focus:  { lost: boolean }        窗口是否失去焦点
  //     page: {
  //       hasNext: boolean               页面上是否还有「下一节」入口
  //       confirmDialogVisible: boolean  「还有任务点未完成」确认框是否可见
  //       riskControlWarning: boolean    多端登录风控警告
  //       faceCaptureRequired: boolean   该课程是否启用人脸抓拍
  //     }
  //     card: { active, total, chapterQuiz? }  当前卡片信息；仅显式测验标题可放行未知任务
  //     tree: null | { nodes: [{ id, label, count, unfinished, current }] }
  //       章节树（ADR 0010）。null = 树不可用（容器缺失 / 没有节节点 / 认不出当前节点）。
  //       label 是节点短号（4.1 这种），供状态条拼文案；unfinished = 树上有未完成计数；current = 当前节点
  //     taskPoints: [{ id, kind, completed }]  **当前卡片**的任务点，按页面顺序；kind ∈ KIND
  //     media: null | { key, currentTime, paused, ended, failed }
  //       key —— 这一个媒体元素的稳定标识，用来判断「起播是否已经请求过」
  //   }
  //
  // 记忆 memory —— 跨 tick 的纯数据，本函数返回「下一份」，驱动循环只负责搬运。
  // 动作 action —— { kind }，kind ∈ ACTION；STOP 时另带 reason。

  function initialMemory() {
    return {
      contextKey: null,
      nodeId: null,           // 局部记忆所属节点；按实际到达重置，不按跳转请求预先重置
      nodeScans: [],          // 本轮完整扫描账本：{ nodeId, count, unfinished, total, visited, sawUnfinished, checks }
      scanRecorded: false,    // 当前这一遍完整扫描是否已经入账
      scanRestorePending: false, // 等当前章节及卡片布局到位后，再核对已存的完整扫描
      scanRestoreSince: null, // 卡片数暂时少于已存证据时的有界等待
      treeRestoreSince: null, // 目录暂缺已存节点时的有界等待
      mediaKey: null,
      locallyCompletedTaskIds: [],
      awaitingMediaEnd: false,// 已接手的媒体必须等真实 ended，完成标记/暂停/短暂消失都不算结束
      lastSample: null,        // { at, currentTime } 上次 currentTime 发生变化的时刻
      endedAt: null,           // 当前媒体播完的时刻
      unreadySince: null,      // 页面连续给不出「媒体」（或卡片层认不出来）的起点
      mediaLoading: null,      // { reopenRequested }，只属于当前缺失播放器
      completionWait: null,    // { key, since }；不在上报结果未确认时重开播放器
      seenMediaTasks: false,   // 本次章节实际出现过媒体任务，不以局部扫描代替平台完成
      chapterWait: null,       // { since, reopenRequested }
      nonMediaCardTotal: null,
      nonMediaTasksByCard: {}, // 整章所有已检查卡片的未完成非媒体任务 ID，不能仅数末卡
      unknownTasksByCard: {},   // 未识别类型的未完成项可能是播放器，不得当作已检查后跳过
      unidentifiedCards: {},   // 有视频或音频模块，但平台尚未给出任务编号
      unidentifiedSince: null,
      emptyCardSince: null,    // 本卡片连续「一个任务点都没有」的起点
      treeUnreadySince: null,  // 章节树连续拿不到的起点（到点就回退到「下一节」，ADR 0010）
      // 树说本节点还有未完成、脚本却一个未完成任务点都没看到的起点（ADR 0011）。
      // 带上 nodeId：换个节点就重新计时，免得旧账把新节点的复查窗口提前用光。
      treeMismatch: null,      // { nodeId, since }
      lastAction: null,        // { kind, at } 上次发出的动作
      advanceSignature: null,  // 上次点「下一节」时看到的任务点签名
      advanceRequested: null,  // 无树回退的首次推进请求：{ signature, at }，无响应时有界停止
      startRequestedKey: null, // 已经替哪个媒体请求过起播（spec：起播不重试）
      jumpRequested: null,     // { id, at } 已经请求跳过哪个节点 —— 同一个目标只跳一次（ADR 0010）
      // 当前故障的续播记录，恢复实际进度后整个清除：
      // { key, attempts, dueAt, lastTime, lastAt, progressSince, progressTime,
      //   failedSince, loadRecoveryRequested }
      resume: null,
      stallRecovery: null,    // { key, attempts, dueAt, lastTime, lastAt, progressSince, progressTime }
      scan: null,              // 本节点当前扫描：{ total, visited, sawUnfinished, revision }
      pending: null,           // 当前这次等待：{ kind ∈ PENDING, dueAt, …文案要拼的数字 }；没有倒计时可报就是 null
    }
  }

  function normalizeMemory(mem) {
    return Object.assign(initialMemory(), mem || null)
  }

  // 节点局部状态全部重置；运行级账本及必要的导航防抖保留。
  function resetNodeMemory(mem, nodeId) {
    const fresh = initialMemory()
    fresh.contextKey = mem.contextKey
    fresh.nodeId = nodeId
    fresh.nodeScans = mem.nodeScans
    fresh.treeRestoreSince = mem.treeRestoreSince
    const last = mem.lastAction
    if (last && (last.kind === ACTION.JUMP_NODE || last.kind === ACTION.ADVANCE ||
        last.kind === ACTION.CONFIRM_ADVANCE)) fresh.lastAction = last
    fresh.advanceSignature = mem.advanceSignature
    fresh.jumpRequested = mem.jumpRequested
    return fresh
  }

  // 这批「从某个时刻起算」的字段都是同一形状：没见过就现在开始算，见过就沿用
  function since(previous, now) {
    return previous === null ? now : previous
  }

  // 这一次等待是等什么、等到什么时候 —— 状态条拿它报倒计时。
  // 纯数据，不含文案：文案在状态条那一层（PENDING_TEXT）。
  // extra 用来捎带文案要拼的本轮重试次数
  function pendingOf(kind, dueAt, extra) {
    return Object.assign({ kind: kind, dueAt: dueAt }, extra || null)
  }

  function resumePending(resume) {
    return pendingOf(PENDING.AUTO_RESUME, resume.dueAt, { attempt: resume.attempts + 1 })
  }

  // pending 省略 = 这一次等待没有倒计时可报（例如「正在播、什么都不做」）
  function wait(mem, pending) {
    return { action: { kind: ACTION.WAIT }, memory: Object.assign({}, mem, { pending: pending || null }) }
  }

  function stop(mem, reason) {
    return { action: { kind: ACTION.STOP, reason }, memory: Object.assign({}, mem, { pending: null }) }
  }

  // 同类动作在冷却期内不重复发出 —— 让「点一下」不会变成「点很多下」。
  // 冷却期的倒计时只对「推进」这一支单独报：定位那一支永远与「再等 N 秒就停下」并存，
  // 报后者更有用（见 waitForPlayable），所以它不单独占一个 PENDING。
  function throttledAction(kind, mem, now, guardMs, extra) {
    const window = guardMs === undefined ? C.ACTION_COOLDOWN_MS : guardMs
    const last = mem.lastAction
    if (last && last.kind === kind && now - last.at < window) {
      const advancing = kind === ACTION.ADVANCE || kind === ACTION.CONFIRM_ADVANCE || kind === ACTION.JUMP_NODE
      return advancing ? wait(mem, pendingOf(PENDING.ADVANCE_COOLDOWN, last.at + window)) : wait(mem)
    }
    return {
      action: Object.assign({ kind }, extra || null),
      memory: Object.assign({}, mem, { lastAction: { kind, at: now }, pending: null }),
    }
  }

  // 「可播的未完成任务点」—— 决策核心与适配层共用同一个判据，别各写一份
  function isPlayableUnfinished(t) {
    return !t.completed && (t.kind === KIND.VIDEO || t.kind === KIND.AUDIO)
  }

  // 章节树的「可用」判据：要有节点，而且要认得出当前节点 —— 认不出来就判不了「它之后」（ADR 0010）。
  // 不可用一律折成 null，调用方据此决定「先等它铺好」还是「回退到点下一节」。
  function usableTree(observation) {
    const tree = observation.tree
    if (!tree || !tree.nodes || tree.nodes.length === 0) return null
    for (let i = 0; i < tree.nodes.length; i++) {
      if (tree.nodes[i].current) return tree
    }
    return null
  }

  function currentNodeOf(tree) {
    if (!tree || !Array.isArray(tree.nodes)) return null
    for (let i = 0; i < tree.nodes.length; i++) {
      if (tree.nodes[i].current) return tree.nodes[i]
    }
    return null
  }

  function nodeHasUnfinished(node) {
    return !!node.unfinished || (Number.isFinite(node.count) && node.count > 0)
  }

  function scannedNodeOf(mem, node) {
    return mem.nodeScans.find((entry) => entry.nodeId === node.id)
  }

  function sameNodeRevision(entry, node) {
    const count = Number.isFinite(node.count) ? node.count : null
    return entry.count === count && entry.unfinished === nodeHasUnfinished(node)
  }

  function restoreNodeScan(mem, node, card) {
    if (!mem.scanRestorePending || !node) return mem
    const entry = scannedNodeOf(mem, node)
    if (!entry || (!sameNodeRevision(entry, node) && entry.checks < C.NODE_SCAN_MAX_PASSES)) {
      return Object.assign({}, mem, { scanRestorePending: false, scanRestoreSince: null })
    }
    // The directory and card switcher can arrive in separate observations.
    // Retain the original revision when its recheck budget is exhausted;
    // visible new work still invalidates this coverage below.
    if (!validCard(card) || entry.total !== card.total) return mem
    return Object.assign({}, mem, {
      scanRestorePending: false,
      scanRestoreSince: null,
      scanRecorded: true,
      scan: {
        total: entry.total, visited: entry.visited.slice(), sawUnfinished: entry.sawUnfinished,
        revision: { count: entry.count, unfinished: entry.unfinished },
      },
    })
  }

  // 稳定的 PDF/未知/作业节点一轮只扫一次。计数或完成态变化可再扫一次，
  // 给后来出现的视频一个机会；即使计数反复抖动，也不会不断重开扫描预算。
  function mayScanNode(mem, node) {
    const entry = scannedNodeOf(mem, node)
    if (!entry) return nodeHasUnfinished(node)
    return entry.checks < C.NODE_SCAN_MAX_PASSES && !sameNodeRevision(entry, node)
  }

  function nextUnfinishedNode(tree, mem) {
    const currentIndex = tree.nodes.findIndex((node) => node.current)
    for (let i = currentIndex + 1; i < tree.nodes.length; i++) {
      if (mayScanNode(mem, tree.nodes[i])) return tree.nodes[i]
    }
    for (let i = 0; i < currentIndex; i++) {
      if (mayScanNode(mem, tree.nodes[i])) return tree.nodes[i]
    }
    return null
  }

  // 只由 moveOn 在全部卡片均已检查、且没有媒体待结束时调用。
  function recordNodeScan(mem, node) {
    if (mem.scanRecorded) return mem
    const previous = scannedNodeOf(mem, node)
    // 记录扫描开始时的版本。扫描末尾才变化的计数不应掩盖前面卡片中新出现的视频。
    const revision = mem.scan.revision || node
    const entry = {
      nodeId: node.id,
      count: Number.isFinite(revision.count) ? revision.count : null,
      unfinished: nodeHasUnfinished(revision),
      total: mem.scan.total,
      visited: mem.scan.visited.slice(),
      sawUnfinished: mem.scan.sawUnfinished,
      checks: Math.min(previous ? previous.checks + 1 : 1, C.NODE_SCAN_MAX_PASSES),
    }
    return Object.assign({}, mem, {
      scanRecorded: true,
      scanRestorePending: false,
      nodeScans: mem.nodeScans.filter((item) => item.nodeId !== node.id).concat(entry),
    })
  }

  function treeHasUnfinished(tree, mem) {
    if (tree.nodes.some(nodeHasUnfinished)) return true
    // 树即便报 0，也不能盖过同一版本节点中实际观察到的未完成任务。
    return mem.nodeScans.some((entry) => {
      const node = tree.nodes.find((item) => item.id === entry.nodeId)
      return node ? entry.sawUnfinished && sameNodeRevision(entry, node)
        : entry.sawUnfinished || entry.unfinished
    })
  }

  // 任务点签名：用来区分「点了没反应」和「已经翻到别处了」
  function signatureOf(taskPoints) {
    return taskPoints.map((t) => t.id + (t.completed ? '1' : '0')).join(',')
  }

  function advance(taskPoints, mem, now) {
    const signature = signatureOf(taskPoints)
    const previous = mem.advanceRequested
    const requested = previous && previous.signature === signature ? previous : { signature, at: now }
    if (now - requested.at >= C.UNREADY_TIMEOUT_MS) return stop(mem, STOP_REASON.MEDIA_NOT_FOUND)
    const unchanged = mem.advanceSignature !== null && mem.advanceSignature === signature
    const result = throttledAction(ACTION.ADVANCE, mem, now, unchanged ? C.ADVANCE_REPEAT_GUARD_MS : 0)
    if (result.action.kind === ACTION.WAIT) return result
    return {
      action: result.action,
      // 页面要翻了，重新开始算「本卡片是空的」—— 别把上一张卡片的计时等到新节点头上
      memory: Object.assign({}, result.memory, {
        advanceSignature: signature, advanceRequested: requested, emptyCardSince: null,
      }),
    }
  }

  // 「可播单元要跨卡片找」这件事的账本：
  // 一张卡片给出可播单元，搜索就按 spec 写死的顺序从第 1 张卡片重来；
  // 没给出可播单元就把它记下来，记满本节点全部卡片 = 本节点已无可播单元（只剩 PPT）。
  // card.total === 0 表示「卡片层认不出来」（有切换器却没有活动卡片），此时不记也不下结论。
  // provisional = 这张卡片还在「一个任务点都没有」的窗口期里：内容可能只是还没渲染出来，
  // 这一笔不能记（记了就等于「这个节点没什么可做的」，会把它真的跳过）。
  function withCardScan(mem, card, cardGaveWork, cardHasUnfinished, provisional, node) {
    if (cardGaveWork) return Object.assign({}, mem, {
      scan: null, scanRecorded: false, scanRestorePending: false, scanRestoreSince: null,
    })
    if (provisional) return mem
    if (!validCard(card)) return Object.assign({}, mem, { scan: null, scanRecorded: false })
    const previous = mem.scan && mem.scan.total === card.total
      ? mem.scan
      : {
        total: card.total, visited: [], sawUnfinished: false,
        revision: node ? { count: node.count, unfinished: nodeHasUnfinished(node) } : null,
      }
    const visited = previous.visited.indexOf(card.active) >= 0
      ? previous.visited
      : previous.visited.concat(card.active)
    return Object.assign({}, mem, {
      scan: {
        total: card.total,
        visited: visited,
        sawUnfinished: previous.sawUnfinished || cardHasUnfinished,
        revision: previous.revision,
      },
    })
  }

  function validCard(card) {
    return Number.isInteger(card.total) && card.total > 0 &&
      Number.isInteger(card.active) && card.active >= 1 && card.active <= card.total
  }

  // 本节点的全部卡片是否都看过了。
  // 只有一张卡片时，当前这张就是全部；卡片层认不出来时一律算「没看遍」——宁可停下也不跳。
  function scanCoversNode(mem, card) {
    if (!validCard(card)) return false
    const scan = mem.scan
    if (!scan || scan.total !== card.total) return false
    for (let i = 1; i <= card.total; i++) {
      if (scan.visited.indexOf(i) < 0) return false
    }
    return true
  }

  // spec 写死的查找顺序：从第 1 张卡片起。切卡片就切到「还没找过的卡片里序号最小的那张」。
  // 返回 null = 别切（卡片层认不出来时宁可原地等超时停下，也不瞎点）。
  function nextCardToVisit(mem, card) {
    if (!validCard(card)) return null
    const scan = mem.scan
    if (!scan || scan.total !== card.total) return 1
    for (let i = 1; i <= card.total; i++) {
      if (scan.visited.indexOf(i) < 0) return i
    }
    return 1
  }

  function decide(observation, memory) {
    let mem0 = normalizeMemory(memory)
    const now = observation.now
    const page = observation.page || {}
    const card = observation.card || { active: 1, total: 1 }
    // 章节树（ADR 0010）：能拿到就用它选下一个要跳过去的节点，拿不到就等 / 回退
    const tree = usableTree(observation)

    // 1. 用户按了「停止」
    if (observation.userStopped) return stop(mem0, STOP_REASON.USER_STOPPED)

    // 2. 平台风控 / 3. 人脸抓拍 —— 这两类不是脚本能处理的事，直接交给用户
    if (page.riskControlWarning) return stop(mem0, STOP_REASON.LOGIN_RISK_CONTROL)
    if (page.faceCaptureRequired) return stop(mem0, STOP_REASON.FACE_CAPTURE_COURSE)

    if (observation.contextKey !== undefined && observation.contextKey !== mem0.contextKey) {
      mem0 = Object.assign(initialMemory(), { contextKey: observation.contextKey })
    }
    const current = tree ? currentNodeOf(tree) : null
    if (current && current.id !== mem0.nodeId) {
      mem0 = resetNodeMemory(mem0, current.id)
      // 实际到达目标或用户手动换了节点，旧跳转均已失去等待意义。
      mem0 = Object.assign({}, mem0, { jumpRequested: null, scanRestorePending: true })
    } else if (current && mem0.jumpRequested && current.id === mem0.jumpRequested.id) {
      mem0 = Object.assign({}, mem0, { jumpRequested: null })
    }
    // 跳转未到位期间不把旧 DOM 重扫成另一节点，也不切卡片或走下一节回退。
    if (mem0.jumpRequested) {
      const dueAt = mem0.jumpRequested.at + C.UNREADY_TIMEOUT_MS
      if (now >= dueAt) return stop(mem0, STOP_REASON.MEDIA_NOT_FOUND)
      return wait(mem0, pendingOf(PENDING.UNREADY, dueAt))
    }
    // 当前节点在入账后发生计数变化：重开一次真正的卡片扫描，不复用旧覆盖证明。
    if (current && mem0.scanRecorded && mayScanNode(mem0, current)) {
      mem0 = resetNodeMemory(mem0, current.id)
    }
    const taskPoints = observation.taskPoints || []
    const media = observation.media || null
    if (!media && mem0.resume) {
      mem0 = Object.assign({}, mem0, {
        resume: Object.assign({}, mem0.resume, {
          progressSince: null, progressTime: null, lastAt: now, failedSince: null,
        }),
      })
    }
    if (!media && mem0.stallRecovery) {
      mem0 = Object.assign({}, mem0, {
        stallRecovery: Object.assign({}, mem0.stallRecovery, {
          progressSince: null, progressTime: null, lastAt: now, failedSince: null,
        }),
      })
    }
    // 无树回退只能以任务签名变化识别换页；有树时始终按节点身份判断。
    if (!tree && mem0.advanceSignature !== null && mem0.lastAction &&
        (mem0.lastAction.kind === ACTION.ADVANCE || mem0.lastAction.kind === ACTION.CONFIRM_ADVANCE) &&
        signatureOf(taskPoints) !== mem0.advanceSignature) {
      mem0 = resetNodeMemory(mem0, null)
      mem0 = Object.assign({}, mem0, { advanceSignature: null })
    }

    // 「要播的」与「脚本播不了的」是两个集合：PPT、以及被判成**认不出类型**的任务点都归后者
    // （ADR 0005 / 0007）。它们不参与播放，但要参与「本节点还有没有要做的事」这个判断。
    const unfinished = taskPoints.filter((t) => !t.completed)
    const playable = unfinished.filter(isPlayableUnfinished)
    const unidentified = page.unidentifiedMediaTask === true
    const unidentifiedSince = unidentified ? since(mem0.unidentifiedSince, now) : null
    if (taskPoints.some(t => t.kind === KIND.VIDEO || t.kind === KIND.AUDIO)) {
      mem0 = Object.assign({}, mem0, { seenMediaTasks: true })
    }
    if (validCard(card)) {
      const previous = mem0.nonMediaCardTotal === card.total
        ? mem0.nonMediaTasksByCard : {}
      const previousUnknown = mem0.nonMediaCardTotal === card.total
        ? mem0.unknownTasksByCard : {}
      const unidentifiedCards = { ...(mem0.nonMediaCardTotal === card.total ? mem0.unidentifiedCards : {}) }
      if (unidentified) unidentifiedCards[card.active] ??= now
      else delete unidentifiedCards[card.active]
      mem0 = Object.assign({}, mem0, {
        nonMediaCardTotal: card.total,
        unidentifiedCards,
        nonMediaTasksByCard: Object.assign({}, previous, {
          [card.active]: unfinished.filter(t =>
            t.kind !== KIND.VIDEO && t.kind !== KIND.AUDIO).map(t => t.id),
        }),
        unknownTasksByCard: Object.assign({}, previousUnknown, {
          [card.active]: card.chapterQuiz === true ? [] :
            unfinished.filter(t => t.kind === KIND.UNKNOWN).map(t => t.id),
        }),
      })
    }
    if (playable.length > 0) mem0 = Object.assign({}, mem0, { chapterWait: null })
    if (media) {
      if (mem0.mediaKey !== media.key) {
        mem0 = Object.assign({}, mem0, {
          mediaKey: media.key, awaitingMediaEnd: false, endedAt: null,
          lastSample: null, startRequestedKey: null, resume: null, stallRecovery: null,
          mediaLoading: null,
          completionWait: null,
        })
      }
      mem0 = Object.assign({}, mem0, {
        awaitingMediaEnd: !media.ended &&
          (mem0.awaitingMediaEnd || playable.length > 0 || !media.paused || media.currentTime > 0),
      })
    }

    if (playable.length > 0 || mem0.awaitingMediaEnd) {
      // New work retires the old coverage for this visit, even if the badge
      // changes before ended or the player temporarily disappears.
      mem0 = Object.assign({}, mem0, { scanRestorePending: false, scanRestoreSince: null })
    } else {
      mem0 = restoreNodeScan(mem0, current, card)
      if (!current && mem0.scanRestorePending && mem0.nodeScans.length > 0) {
        const treeUnreadySince = since(mem0.treeUnreadySince, now)
        mem0 = Object.assign({}, mem0, { treeUnreadySince })
        if (now - treeUnreadySince < C.TREE_READY_GRACE_MS) {
          return wait(mem0, pendingOf(PENDING.TREE_NOT_READY, treeUnreadySince + C.TREE_READY_GRACE_MS))
        }
      }
      if (current && mem0.scanRestorePending) {
        const entry = scannedNodeOf(mem0, current)
        if (!validCard(card) || card.total < entry.total) {
          const scanRestoreSince = since(mem0.scanRestoreSince, now)
          mem0 = Object.assign({}, mem0, { scanRestoreSince })
          if (now - scanRestoreSince < C.TREE_READY_GRACE_MS) return wait(mem0)
        }
        // A larger layout, or a smaller one stable past the readiness window,
        // needs a real scan. Do not resurrect its older proof on a later tick.
        mem0 = Object.assign({}, mem0, { scanRestorePending: false, scanRestoreSince: null })
      }
    }

    // 4. 本卡片一个任务点都没有 —— 先当「内容还没渲染出来」，给它一个窗口期。
    //    窗口期里不记账：记了就等于「这个节点没什么可做的」，会把真任务点也跳过去（ADR 0006）
    const emptyCardSince = taskPoints.length === 0 ? since(mem0.emptyCardSince, now) : null
    const emptyCardProvisional = emptyCardSince !== null && now - emptyCardSince < C.EMPTY_CARD_GRACE_MS

    // 5. 卡片账本：可播单元要找遍本节点的全部卡片（DOM 里只有 active 那张的内容）
    let mem = withCardScan(mem0, card, playable.length > 0 || mem0.awaitingMediaEnd,
      unfinished.length > 0 || unidentified, emptyCardProvisional && !unidentified, current)
    mem = Object.assign({}, mem, { emptyCardSince, unidentifiedSince })
    const scannedAll = scanCoversNode(mem, card)

    // 6. 未完成确认框（ADR 0002 / 0005 / 0007）：扫遍全部卡片、未完成的全是**脚本播不了的**
    //    （PPT 或认不出类型），才替用户点确认。
    //    ⚠️ 这一步必须排在「本卡片空就推进」前面：平台说还有没做的、脚本却一个未完成都没看见时，
    //    这里是唯一会停下来的地方。
    //    ⚠️ 这张确认框只在**章节树不可用的回退路径**上会遇到（它由点「下一节」触发，见 ADR 0010）；
    //    树可用时，同一个安全网由有界复查窗口与未完成扫描结果承担。
    if (page.confirmDialogVisible) {
      const awaitingId = waitForTaskIdentification()
      if (awaitingId) return awaitingId
      if (mem.advanceRequested && now - mem.advanceRequested.at >= C.UNREADY_TIMEOUT_MS) {
        return stop(mem, STOP_REASON.MEDIA_NOT_FOUND)
      }
      const unknownCards = Object.entries(mem.unknownTasksByCard || {})
        .filter(([, ids]) => Array.isArray(ids) && ids.length > 0)
        .map(([index]) => Number(index))
        .filter(Number.isInteger)
        .sort((left, right) => left - right)
      if (unknownCards.length > 0) {
        if (validCard(card) && unknownCards[0] !== card.active) {
          return throttledAction(ACTION.OPEN_TASK_POINT, mem, now, undefined, {
            card: unknownCards[0],
          })
        }
        return wait(mem, pendingOf(PENDING.CHAPTER_CONFIRMATION, now))
      }
      if (scannedAll && playable.length === 0 && !mem.awaitingMediaEnd &&
          !(media && media.ended && (mem.endedAt === null || now - mem.endedAt < C.ADVANCE_DELAY_MS))) {
        // 扫遍了却一个未完成任务点都没看到，平台却弹了确认框 —— 两边有一边错了，停下让人看
        if (mem.scan && mem.scan.sawUnfinished) {
          if (!mem.advanceRequested) {
            const signature = signatureOf(taskPoints)
            mem = Object.assign({}, mem, {
              advanceSignature: signature, advanceRequested: { signature, at: now },
            })
          }
          return throttledAction(ACTION.CONFIRM_ADVANCE, mem, now)
        }
        return stop(mem, STOP_REASON.DIALOG_WITHOUT_UNFINISHED)
      }
      return stop(mem, STOP_REASON.MEDIA_INCOMPLETE_CONFIRM)
    }

    // 7. 本卡片是空的：窗口期内先等；窗口期过了就照卡片账本办 ——
    //    没扫遍本节点的其他卡片就去扫，扫遍了就推进（ADR 0006：只剩资料附件的节点直接推进）
    if (emptyCardProvisional && !unidentified && !media && !mem.awaitingMediaEnd) {
      return wait(mem, pendingOf(PENDING.EMPTY_CARD, emptyCardSince + C.EMPTY_CARD_GRACE_MS))
    }
    if (taskPoints.length === 0 && !media && !mem.awaitingMediaEnd) return locateOrAdvance()

    // 已 ended 的旧媒体不算交出了下一个可播单元，否则完成态迟迟不刷新时会无限重开等待窗口。
    if (media && !media.ended) mem = Object.assign({}, mem, {
      unreadySince: null, mediaLoading: null,
    })

    // 8. Only actual stable playback clears this incident's counter. A play()
    // promise or paused=false with frozen time is not recovery.
    if (mem.resume && media) {
      const previous = mem.resume
      const advanced = !media.failed && !media.paused && media.currentTime > previous.lastTime
      const consecutive = advanced && now - previous.lastAt <= C.RESUME_SAMPLE_GAP_MS &&
        previous.progressSince !== null
      const progressSince = advanced ? (consecutive ? previous.progressSince : now) : null
      const progressTime = advanced ? (consecutive ? previous.progressTime : media.currentTime) : null
      if (progressSince !== null && now - progressSince >= C.RESUME_CONFIRM_MS &&
          (media.currentTime - progressTime) * 1000 >= C.RESUME_CONFIRM_MS) {
        mem = Object.assign({}, mem, {
          resume: null, lastSample: { at: now, currentTime: media.currentTime },
        })
      } else {
        mem = Object.assign({}, mem, {
          resume: Object.assign({}, previous, {
            lastTime: media.currentTime, lastAt: now, progressSince, progressTime,
            failedSince: media.failed ? since(previous.failedSince, now) : null,
            dueAt: advanced ? Math.max(previous.dueAt, now + C.STALL_TIMEOUT_MS) : previous.dueAt,
          }),
        })
      }
    }

    // 8b. 本节点已经没有可播的未完成任务点了 → 把注意力挪走（换卡片 / 跳节点），
    //     别再去按一个**已完成**任务点的播放键 —— 旧行为在「打开一个早已做完的节点」时会先起播一下
    //     它的媒体再推进（ADR 0010 要的正是这段浪费）。
    //     ⚠️ 排在「播完固定等一段」前面时会把那 15 秒吞掉，所以 ended 的那一条要留出口子。
    //     ⚠️ 手上这条媒体**正在播**时也不走（ADR 0011）：平台的「判定完成」可以早于 ended —— 实测 489 秒的
    //     视频在 437 秒（89%，还剩 53 秒）就戴上了 ans-job-finished，而章节树要再等 3–6 秒才把那个计数
    //     刷新掉。当场走不但少看一截，还会正好撞进那几秒窗口（DOM 说做完了、树说没做完 → 判定不可信）。
    //     所以：正在播就让它播到底（ended → 第 10 步），播不动了（暂停 / 加载失败 / 卡住）各有自己的出口。
    if (playable.length === 0 && !mem.awaitingMediaEnd &&
        !(media && (media.ended || !media.paused))) return locateOrAdvance()

    // Preserve an existing stall budget across loading errors and pauses.
    if (media && !media.ended && mem.stallRecovery) return recoverStalled()

    // 9. Media errors keep retrying; a separate once-per-chapter navigation
    // budget can additionally reopen the resource without ending playback.
    if (media && media.failed) return resumeOrRetry()

    // 10. 播完了：固定等一段，再去找下一个可播单元，并清除本媒体恢复记录。
    if (media && media.ended) {
      const endedAt = since(mem.endedAt, now)
      mem = Object.assign({}, mem, { endedAt, resume: null, stallRecovery: null })
      const locallyCompleted = media.taskId &&
        mem.locallyCompletedTaskIds.includes(media.taskId)
      if (media.taskCompleted === false && !media.taskId) {
        return stop(mem, STOP_REASON.TASK_CONFIRMATION_UNIDENTIFIED)
      }
      if (media.taskCompleted === false && !locallyCompleted) {
        const previous = mem.completionWait
        const completionWait = previous && previous.key === media.key &&
          previous.taskId === media.taskId
          ? previous : { key: media.key, taskId: media.taskId, since: now }
        mem = Object.assign({}, mem, { completionWait })
        if (now - completionWait.since >= C.TASK_CONFIRMATION_TIMEOUT_MS) {
          if (!media.taskId) return stop(mem, STOP_REASON.TASK_CONFIRMATION_UNIDENTIFIED)
          const locallyCompletedTaskIds = Array.from(new Set(
            mem.locallyCompletedTaskIds.concat(media.taskId)
          ))
          return {
            action: {
              kind: ACTION.ACKNOWLEDGE_ENDED_TASK,
              taskId: media.taskId,
              mediaKey: media.key,
            },
            memory: Object.assign({}, mem, {
              locallyCompletedTaskIds,
              completionWait: null,
            }),
          }
        }
        return wait(mem, pendingOf(PENDING.TASK_CONFIRMATION,
          completionWait.since + C.TASK_CONFIRMATION_TIMEOUT_MS))
      }
      mem = Object.assign({}, mem, { completionWait: null })
      if (now - endedAt < C.ADVANCE_DELAY_MS) {
        // 到期要跳节点时就把目标短号一并交给状态条（「N 秒后跳到 4.2」）；否则只说「继续推进」
        return wait(mem, pendingOf(PENDING.ADVANCE_DELAY, endedAt + C.ADVANCE_DELAY_MS, {
          label: pendingJumpLabel(),
        }))
      }
      return locateOrAdvance()
    }
    mem = Object.assign({}, mem, { endedAt: null })

    // 11. 暂停后持续续播，实际恢复后清除当前故障记录。
    if (media && media.paused) {
      // 11a. 还没起播：替它请求一次起播，同一个媒体只请求一次。**首次请求仍然立刻发**，
      //      后续失败由持续续播接管。
      //      起播请求**不走冷却**：同一个媒体只请求一次已由 startRequestedKey 守住；
      //      再叠一层冷却反而会把那次请求吞掉（冷却返回 WAIT 时 key 已经记下，之后不再发）
      if (media.currentTime === 0 && mem.startRequestedKey !== media.key) {
        mem = Object.assign({}, mem, { startRequestedKey: media.key })
        return throttledAction(ACTION.START, mem, now, 0)
      }
      // 11b. 已起播又暂停或起播后没动，都继续正常续播，不因次数终止。
      return resumeOrRetry()
    }

    // 12. 卡住：播放中 currentTime 长时间不前进
    let pending = null
    if (media) {
      // 本 tick 的 currentTime 和上次采样一样 = 进度真的没动，这时才报倒计时。
      // 正常播放时每次采样都在前进，报的是「还剩 Ns」，而不是一条吓人的「会停下」
      const advanced = !mem.lastSample || mem.lastSample.currentTime !== media.currentTime
      const sample = advanced ? { at: now, currentTime: media.currentTime } : mem.lastSample
      mem = Object.assign({}, mem, { lastSample: sample })
      if (now - sample.at >= C.STALL_TIMEOUT_MS) return recoverStalled()
      if (!advanced) pending = pendingOf(PENDING.STALLED, sample.at + C.STALL_TIMEOUT_MS)
    } else {
      mem = Object.assign({}, mem, { lastSample: null })
    }

    // 13. 有媒体在播 —— 什么都不做。两条路都落到这里：本卡片还有可播的未完成任务点；
    //     或者本节点已经没有可播单元、但手上这条刚被平台判定完成的媒体还在播（ADR 0011，第 8b 步没放它走）。
    if (media) return wait(mem, pending)

    // 14. 该去找下一个可播单元了
    return locateOrAdvance()

    function recoverStalled() {
      let recovery = mem.stallRecovery || {
        key: media.key, attempts: 0, dueAt: now,
        lastTime: media.currentTime, lastAt: now, progressSince: null, progressTime: null,
        failedSince: null, loadRecoveryRequested: false,
      }
      const advanced = !media.paused && !media.failed && media.currentTime > recovery.lastTime
      const consecutive = advanced && now - recovery.lastAt <= C.STALL_RECOVERY_SAMPLE_GAP_MS &&
        recovery.progressSince !== null
      const progressSince = advanced ? (consecutive ? recovery.progressSince : now) : null
      const progressTime = advanced ? (consecutive ? recovery.progressTime : media.currentTime) : null
      recovery = Object.assign({}, recovery, {
        lastTime: media.currentTime, lastAt: now, progressSince, progressTime,
        failedSince: media.failed ? since(recovery.failedSince ?? null, now) : null,
        // A healthy sample retires the old retry deadline. A later buffering
        // sample must receive a full stall window before another pause/play.
        dueAt: advanced ? Math.max(recovery.dueAt, now + C.STALL_TIMEOUT_MS) : recovery.dueAt,
      })
      if (progressSince !== null && now - progressSince >= C.STALL_RECOVERY_CONFIRM_MS &&
          (media.currentTime - progressTime) * 1000 >= C.STALL_RECOVERY_CONFIRM_MS) {
        return wait(Object.assign({}, mem, {
          stallRecovery: null, resume: null,
          lastSample: { at: now, currentTime: media.currentTime },
        }))
      }
      mem = Object.assign({}, mem, { stallRecovery: recovery })
      if (media.failed && !recovery.loadRecoveryRequested && recovery.failedSince !== null &&
          now - recovery.failedSince >= C.MEDIA_RECOVERY_DELAY_MS) {
        recovery = Object.assign({}, recovery, { loadRecoveryRequested: true })
        return {
          action: { kind: ACTION.RECOVER_MEDIA },
          memory: Object.assign({}, mem, { stallRecovery: recovery }),
        }
      }
      // Let a progressing player finish confirmation without interrupting it.
      if (advanced || now < recovery.dueAt) {
        return wait(mem, pendingOf(PENDING.STALL_RECOVERY,
          advanced ? now + C.TICK_MS : recovery.dueAt,
          { attempt: recovery.attempts + 1, confirming: advanced }))
      }
      const attempts = Math.min(recovery.attempts + 1, 1000000)
      const delay = Math.min(C.STALL_RETRY_MAX_MS,
        C.STALL_RETRY_BASE_MS * Math.pow(2, Math.min(attempts - 1, 30)))
      recovery = Object.assign({}, recovery, {
        attempts, dueAt: now + delay, progressSince: null, progressTime: null,
      })
      return {
        action: { kind: ACTION.RECOVER_STALLED },
        memory: Object.assign({}, mem, {
          stallRecovery: recovery,
          pending: pendingOf(PENDING.STALL_RECOVERY, recovery.dueAt, { attempt: attempts + 1 }),
        }),
      }
    }

    // Counts belong to one incident. Failure caps the delay, never the number
    // of attempts; healthy playback above clears the incident completely.
    function resumeOrRetry() {
      // Paused/error time is not time spent frozen during playback. Retire
      // that baseline even if play() succeeds before currentTime advances.
      mem = Object.assign({}, mem, { lastSample: null })
      const key = media.key
      let resume = mem.resume
      if (!resume || resume.key !== key) {
        resume = {
          key, attempts: 0, dueAt: now + C.RESUME_INTERVAL_MS,
          lastTime: media.currentTime, lastAt: now, progressSince: null, progressTime: null,
          failedSince: media.failed ? now : null, loadRecoveryRequested: false,
        }
        mem = Object.assign({}, mem, { resume: resume })
        return wait(mem, resumePending(resume))
      }
      if (media.failed && !resume.loadRecoveryRequested && resume.failedSince !== null &&
          now - resume.failedSince >= C.MEDIA_RECOVERY_DELAY_MS) {
        resume = Object.assign({}, resume, { loadRecoveryRequested: true })
        return {
          action: { kind: ACTION.RECOVER_MEDIA },
          memory: Object.assign({}, mem, { resume, pending: resumePending(resume) }),
        }
      }
      if (now < resume.dueAt) return wait(mem, resumePending(resume))
      const attempts = Math.min(resume.attempts + 1, 1000000)
      const delay = Math.min(C.RESUME_RETRY_MAX_MS,
        C.RESUME_INTERVAL_MS * Math.pow(2, Math.min(attempts - 1, 30)))
      resume = Object.assign({}, resume, {
        attempts, dueAt: now + delay, progressSince: null, progressTime: null,
      })
      return {
        action: { kind: ACTION.AUTO_RESUME },
        memory: Object.assign({}, mem, { resume, pending: resumePending(resume) }),
      }
    }

    // 「推进」的全部出口：先在本卡片内定位；本卡片没有可播单元就切到还没找过的卡片；
    // 全部卡片都找过、确实没有可播单元了，才真的离开本节点。
    function locateOrAdvance() {
      if (mem.awaitingMediaEnd) return waitForPlayable(null)
      if (playable.length > 0) return waitForPlayable(null)
      if (!validCard(card) && unidentified) return waitForTaskIdentification()
      if (!scannedAll) return waitForPlayable({ card: nextCardToVisit(mem, card) })
      return waitForTaskIdentification() || moveOn()
    }

    function waitForTaskIdentification() {
      const unresolvedCard = Number(Object.keys(mem.unidentifiedCards)[0])
      if (unresolvedCard && unresolvedCard !== card.active && validCard(card)) {
        return throttledAction(ACTION.OPEN_TASK_POINT, mem, now, undefined, { card: unresolvedCard })
      }
      const startedAt = mem.unidentifiedCards[card.active] ?? mem.unidentifiedSince
      if (startedAt === null) return null
      const dueAt = startedAt + C.UNREADY_TIMEOUT_MS
      return now >= dueAt ? stop(mem, STOP_REASON.TASK_IDENTIFICATION_TIMEOUT)
        : wait(mem, pendingOf(PENDING.TASK_IDENTIFICATION, dueAt))
    }

    // 离开本节点：前向优先，到末尾回查前面的未完成节点，完整扫过的稳定节点不再选。
    // 拿不到就先等它铺好（窗口期），仍拿不到才回退到旧的「点下一节」。
    function moveOn() {
      const nonMediaUnfinished = new Set(
        Object.values(mem.nonMediaTasksByCard || {}).flat()
      ).size
      const unknownCards = Object.entries(mem.unknownTasksByCard || {})
        .filter(([, ids]) => Array.isArray(ids) && ids.length > 0)
        .map(([index]) => Number(index))
        .filter(Number.isInteger)
        .sort((left, right) => left - right)
      // A complete card scan is not proof that the current node is complete.
      // An unknown task may be media the adapter cannot classify; revisit its
      // card and hold there rather than silently abandoning playback.
      if (unknownCards.length > 0) {
        if (validCard(card) && unknownCards[0] !== card.active) {
          return throttledAction(ACTION.OPEN_TASK_POINT, mem, now, undefined, {
            card: unknownCards[0],
          })
        }
        return wait(mem, pendingOf(PENDING.CHAPTER_CONFIRMATION, now))
      }
      if (tree) {
        mem = Object.assign({}, mem, { treeUnreadySince: null })
        const current = currentNodeOf(tree)
        const locallyCompletedCount = new Set(mem.locallyCompletedTaskIds || []).size
        if (mem.seenMediaTasks && current && nodeHasUnfinished(current) &&
            (!Number.isFinite(current.count) ||
              current.count > nonMediaUnfinished + locallyCompletedCount)) {
          const chapterWait = mem.chapterWait || { since: now, reopenRequested: false }
          mem = Object.assign({}, mem, { chapterWait })
          if (!chapterWait.reopenRequested &&
              now - chapterWait.since >= C.MEDIA_RECOVERY_DELAY_MS) {
            return {
              action: { kind: ACTION.RECOVER_MEDIA },
              memory: Object.assign({}, mem, {
                chapterWait: Object.assign({}, chapterWait, { reopenRequested: true }),
                pending: pendingOf(PENDING.CHAPTER_CONFIRMATION, now),
              }),
            }
          }
          return wait(mem, pendingOf(PENDING.CHAPTER_CONFIRMATION, now))
        }
        mem = Object.assign({}, mem, { chapterWait: null })
        const missingNodes = mem.nodeScans.some(entry =>
          !tree.nodes.some(node => node.id === entry.nodeId))
        const treeRestoreSince = missingNodes ? since(mem.treeRestoreSince, now) : null
        mem = Object.assign({}, mem, { treeRestoreSince })
        if (missingNodes && now - treeRestoreSince < C.TREE_READY_GRACE_MS) return wait(mem)
        if (!mem.scanRecorded && !mayLeaveCurrentNode()) {
          const pendingMismatch = treeMismatchWait()
          if (pendingMismatch) return pendingMismatch
        }
        mem = Object.assign({}, mem, { treeMismatch: null })
        mem = recordNodeScan(mem, currentNodeOf(tree))
        const target = nextUnfinishedNode(tree, mem)
        // 扫描期间当前节点版本变了、又没有其他候选：留一个 tick 重开最后一次完整复查。
        if (!target && mayScanNode(mem, currentNodeOf(tree))) return wait(mem)
        if (!target) return stop(mem, treeHasUnfinished(tree, mem) || mem.scan.sawUnfinished
          ? STOP_REASON.SCAN_FINISHED_WITH_UNFINISHED : STOP_REASON.COURSE_COMPLETED)
        return jumpTo(target)
      }
      const treeUnreadySince = since(mem.treeUnreadySince, now)
      mem = Object.assign({}, mem, { treeUnreadySince: treeUnreadySince, treeMismatch: null })
      if (now - treeUnreadySince < C.TREE_READY_GRACE_MS) {
        return wait(mem, pendingOf(PENDING.TREE_NOT_READY, treeUnreadySince + C.TREE_READY_GRACE_MS))
      }
      if (page.hasNext === false) return stop(mem, mem.scan.sawUnfinished ||
        mem.nodeScans.some((entry) => entry.sawUnfinished || entry.unfinished)
        ? STOP_REASON.SCAN_FINISHED_WITH_UNFINISHED : STOP_REASON.SCAN_FINISHED_UNVERIFIED)
      return advance(taskPoints, mem, now)
    }

    // 安全网（ADR 0010）：树跳转绕开了平台那张「还有任务点未完成」确认框，所以「能不能走」
    // 改由树自己回答 —— 看到过未完成非媒体任务就可记账离开；
    // 一个未完成任务都没看到时，先等复查窗口，再按未识别未完成节点记账。
    function mayLeaveCurrentNode() {
      const current = currentNodeOf(tree)
      if (!current || !nodeHasUnfinished(current)) return true
      if (Number.isFinite(current.count) &&
          current.count <= new Set(mem.locallyCompletedTaskIds || []).size) return true
      return !!(mem.scan && mem.scan.sawUnfinished)
    }

    // 「解释不清」不立刻停（ADR 0011）：容器的完成态是**客户端当场生效**，章节树的计数要等平台
    // 自己再刷新章节树才更新（原适配观察有数秒滞后）。
    // 于是「刚播完一个任务点」的那一刻必然出现一边说做完了、一边说还有 —— 那是**正常中转态**，
    // 不是判定不可信。先给平台一个复查窗口（TREE_RECHECK_GRACE_MS），到期仍不一致才记账跳过。
    // 账本带 nodeId：换个节点重新计时，旧账不会把新节点的窗口提前用光。
    function treeMismatchWait() {
      const current = currentNodeOf(tree)
      const nodeId = current ? current.id : ''
      const previous = mem.treeMismatch
      const mismatchSince = previous && previous.nodeId === nodeId ? previous.since : now
      mem = Object.assign({}, mem, { treeMismatch: { nodeId: nodeId, since: mismatchSince } })
      if (now - mismatchSince >= C.TREE_RECHECK_GRACE_MS) {
        // 完整扫描仍解释不了树计数，记为本轮已检查；继续找其他视频，最终报告未完成。
        return null
      }
      return wait(mem, pendingOf(PENDING.TREE_UNFINISHED_MISMATCH, mismatchSince + C.TREE_RECHECK_GRACE_MS))
    }

    // 跳节点：同一个目标只跳一次（与 startRequestedKey 同款），
    // 失败判据是**当前节点有没有变成目标**，不是「点了没反应」—— 所以必须记下目标与时刻。
    function jumpTo(target) {
      const requested = mem.jumpRequested
      if (requested && requested.id === target.id) {
        if (now - requested.at >= C.UNREADY_TIMEOUT_MS) return stop(mem, STOP_REASON.MEDIA_NOT_FOUND)
        return wait(mem, pendingOf(PENDING.UNREADY, requested.at + C.UNREADY_TIMEOUT_MS))
      }
      const result = throttledAction(ACTION.JUMP_NODE, mem, now, undefined, { nodeId: target.id })
      if (result.action.kind !== ACTION.JUMP_NODE) return result
      // 等实际节点身份变化再清局部记忆；等待跳转时保留刚完成的扫描证明。
      return {
        action: result.action,
        memory: Object.assign({}, result.memory, {
          jumpRequested: { id: target.id, at: now },
        }),
      }
    }

    // 这一次「播完固定等一段」到期之后要跳哪个节点？只用来给状态条拼短号（ADR 0010 Q9）
    function pendingJumpLabel() {
      if (!tree || playable.length > 0 || !scannedAll || Object.keys(mem.unidentifiedCards).length) return null
      if (!mayLeaveCurrentNode()) return null
      const target = nextUnfinishedNode(tree, mem)
      return target ? target.label : null
    }

    // A known unfinished video can arrive well after its task shell. Keep the
    // current obligation and observe it; timeout is a recovery trigger, not
    // evidence that this task is finished or that playback should terminate.
    function waitForPlayable(extra) {
      const unreadySince = since(mem.unreadySince, now)
      mem = Object.assign({}, mem, { unreadySince, emptyCardSince: null })
      if (!media && (playable.length > 0 || mem.awaitingMediaEnd)) {
        const loading = mem.mediaLoading || { reopenRequested: false }
        mem = Object.assign({}, mem, { mediaLoading: loading })
        if (now - unreadySince >= C.UNREADY_TIMEOUT_MS && !loading.reopenRequested) {
          return {
            action: { kind: ACTION.RECOVER_MEDIA },
            memory: Object.assign({}, mem, {
              mediaLoading: { reopenRequested: true },
              pending: pendingOf(PENDING.MEDIA_LOADING, now),
            }),
          }
        }
        const result = throttledAction(ACTION.OPEN_TASK_POINT, mem, now, undefined, extra)
        return {
          action: result.action,
          memory: Object.assign({}, result.memory, {
            pending: pendingOf(PENDING.MEDIA_LOADING, unreadySince + C.UNREADY_TIMEOUT_MS,
              { grace: now - unreadySince < C.UNREADY_TIMEOUT_MS }),
          }),
        }
      }
      if (now - unreadySince >= C.UNREADY_TIMEOUT_MS) return stop(mem, STOP_REASON.MEDIA_NOT_FOUND)
      const result = throttledAction(ACTION.OPEN_TASK_POINT, mem, now, undefined, extra)
      if (result.action.kind !== ACTION.WAIT) return result
      // 「再等多久就停下」比「多久后重试定位」要紧：两个倒计时并存时留前者
      return wait(result.memory, pendingOf(PENDING.UNREADY, unreadySince + C.UNREADY_TIMEOUT_MS))
    }
  }

  // ============================================================
  // 站点适配层 —— 全站唯一知道目标站点 DOM 的地方
  // ============================================================
  //
  // 下面这些选择器/文案都是按 docs/sites/xuexitong.md 里记下的**已确认事实**写的
  // （卡片层、任务点容器、模块 iframe、确认框、风控文案）。站点改版时改这一处。

  const ADAPTER_FACTS = {
    taskPointContainer: '.ans-attach-ct',       // 任务点容器：完成态看它的 ans-job-finished 类
    jobFinishedClass: 'ans-job-finished',
    moduleFrame: 'iframe[src*="/ananas/modules/"]', // 类型只看这个模块 iframe 的 src
    moduleKind: /\/ananas\/modules\/([a-z]+)\//,
    moduleKindMap: { video: KIND.VIDEO, audio: KIND.AUDIO, pdf: KIND.PPT },
    cardSwitcher: 'ul.prev_ul > li',            // 卡片切换器（在主文档里），活动态带 active 类
    cardId: /^dct\d+$/,                         // 事实上的卡片是 li#dctN
    cardActiveClass: 'active',
    // 章节树（学习页主文档里就有整棵，见 docs/sites/xuexitong.md § 章节树与跳节点）：
    // 节 = `#coursetree` 下 id 形如 `cur<chapterId>` 的 posCatalog_select；「章」是同名 div 但没有 cur 前缀
    treeRoot: '#coursetree',
    treeNode: 'div.posCatalog_select',
    treeNodeId: /^cur\d+$/,
    treeActiveClass: 'posCatalog_active',        // 当前节点，全树唯一
    treeLabel: 'em.posCatalog_sbar',             // 节点短号（4.1 这种，是 em 不是 span —— 真机上验过）
    treeJumpEntry: 'span.posCatalog_name[onclick*="getTeacherAjax"]', // 站点自己的跳节点入口
    unfinishedCountInput: 'input.jobUnfinishCount', // 未完成数（含 PPT）；不渲染就是「本节点没未完成的」
    nextEntry: /下一节/,
    nextOnclick: /PCount\.next/,
    confirmText: /还有任务点未完成/,
    riskControlText: /多端登录|异常学习|其它设备|异地登录|账号.*下?线/,
    faceCaptureText: /人脸抓拍|人脸识别|人脸信息采集|人脸认证|人脸验证|采集人脸信息后继续学习/,
    faceCaptureEnc: /videoFaceCaptureEnc\s*[=:]\s*["']?[A-Za-z0-9+/=]{4,}/,
  }

  const MEDIA_SELECTOR = 'video, audio'
  const MAX_FRAME_DEPTH = 4

  // 遍历所有**同源**文档（主文档 + 逐层 iframe）
  function eachDocument(root, visit, depth) {
    if (depth === undefined) depth = 0
    if (!root || depth > MAX_FRAME_DEPTH) return
    visit(root)
    let frames
    try {
      frames = root.querySelectorAll('iframe')
    } catch (e) {
      return
    }
    for (let i = 0; i < frames.length; i++) {
      let doc = null
      try {
        doc = frames[i].contentDocument // 跨域时抛错或为 null
      } catch (e) {
        doc = null
      }
      if (doc) eachDocument(doc, visit, depth + 1)
    }
  }

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  function ownText(el) {
    let text = ''
    for (let i = 0; i < el.childNodes.length; i++) {
      const node = el.childNodes[i]
      if (node.nodeType === 3) text += node.nodeValue
    }
    return text.replace(/\s+/g, '')
  }

  // 大容器的 textContent 要拼接整棵子树，每秒跑一遍明显拖慢页面。
  // 只在小容器上取全文，够命中要提示的文案。
  function shortText(el, limit) {
    if (!el || el.children.length > 3) return ''
    const text = el.textContent || ''
    if (text.length > (limit || 120)) return ''
    return text.replace(/\s+/g, '')
  }

  // 任务点的类型只看它自己的模块 iframe 的 src：卡片标签不代表内容，
  // ans-job-icon 的类名对音频与 PPT 也是空的。认不出就返回 UNKNOWN，交给决策核心停下。
  function classifyTaskPoint(el) {
    const module = el.querySelector(ADAPTER_FACTS.moduleFrame)
    if (!module) return KIND.UNKNOWN
    const matched = ADAPTER_FACTS.moduleKind.exec(module.getAttribute('src') || '')
    if (matched && ADAPTER_FACTS.moduleKindMap[matched[1]]) {
      return ADAPTER_FACTS.moduleKindMap[matched[1]]
    }
    if (/\/ananas\/modules\/downloadfile(?:\/|$)/i.test(module.getAttribute('src') || '')) {
      return KIND.UNKNOWN
    }
    try {
      const media = module.contentDocument?.querySelector(MEDIA_SELECTOR)
      if (media?.tagName === 'VIDEO') return KIND.VIDEO
      if (media?.tagName === 'AUDIO') return KIND.AUDIO
    } catch (e) { /* A cross-origin module does not prove a playable task. */ }
    return KIND.UNKNOWN
  }

  // 任务点的唯一判据：jobid。模块 iframe 的属性上有，或者 data JSON 里有（PPT 的只写在 data 里）。
  // 两处都读不到就**不是任务点** —— 平台把资料附件（/ananas/modules/downloadfile/）渲染进同一个
  // .ans-attach-ct 容器里，它没有 jobid、不计入 jobUnfinishCount、也不会拦住「下一节」（ADR 0006）。
  function jobIdOf(el) {
    const module = el.querySelector(ADAPTER_FACTS.moduleFrame)
    if (!module) return ''
    const direct = module.getAttribute('jobid')
    if (direct) return direct
    try {
      const data = JSON.parse(module.getAttribute('data') || '{}')
      return data.jobid || data._jobid || ''
    } catch (e) {
      return ''
    }
  }

  let taskPointCache = { at: 0, items: [] }

  // 任务点 = 卡片文档里**带 jobid** 的 .ans-attach-ct 容器，**不**按文案或 icon 找：
  // 已完成的任务点没有「已完成」文案，ans-job-icon 也可能整个不存在。
  function scanTaskPoints() {
    const found = []
    eachDocument(document, function (doc) {
      let all
      try {
        all = doc.querySelectorAll(ADAPTER_FACTS.taskPointContainer)
      } catch (e) {
        return
      }
      for (let i = 0; i < all.length; i++) found.push(all[i])
    })
    // 容器一般不套容器；稳妥起见把嵌套的内层去掉，免得一个任务点被数两次
    const containers = found.filter(function (el) {
      return !found.some(function (other) { return other !== el && other.contains(el) })
    })
    const items = []
    containers.forEach(function (el) {
      const id = jobIdOf(el)
      if (!id) return // 资料附件，或模块 iframe 还没渲染出来 —— 都不是任务点
        const platformCompleted = el.classList.contains(ADAPTER_FACTS.jobFinishedClass)
        items.push({
          id: id,
          kind: classifyTaskPoint(el),
          completed: platformCompleted || locallyCompletedTasks.has(id),
          platformCompleted: platformCompleted,
          el: el,
        })
    })
    return items
  }

  function hasUnidentifiedMediaTask() {
    let pending = false
    eachDocument(document, function (doc) {
      if (pending) return
      for (const container of doc.querySelectorAll(ADAPTER_FACTS.taskPointContainer)) {
        if (container.isConnected === false ||
            container.classList.contains(ADAPTER_FACTS.jobFinishedClass) ||
            jobIdOf(container)) continue
        const kind = classifyTaskPoint(container)
        if (kind === KIND.VIDEO || kind === KIND.AUDIO) {
          pending = true
          return
        }
      }
    })
    return pending
  }

  function currentTaskPoints() {
    const now = Date.now()
    const stale = taskPointCache.items.some(function (t) { return t.el && !t.el.isConnected })
    if (now - taskPointCache.at >= C.TASK_POINT_CACHE_MS || stale || taskPointCache.items.length === 0) {
      taskPointCache = { at: now, items: scanTaskPoints() }
    }
    return taskPointCache.items
  }

  // 有 src / currentSrc / <source> / 读得到的 duration 才算「有可用源」。
  // 卡片文档里那个 <audio id="auditionAudio" src=""> 四样都没有。
  function hasUsableSource(el) {
    if (!el) return false
    if (el.currentSrc) return true
    if (el.getAttribute('src')) return true
    if (el.querySelector && el.querySelector('source[src]')) return true
    return typeof el.duration === 'number' && isFinite(el.duration) && el.duration > 0
  }

  // 媒体元素在任务点的模块 iframe 里，它自己看不到外面的容器，要靠 frameElement 往上一层找
  function containingTaskPoint(el) {
    let frame = null
    try {
      const doc = el.ownerDocument
      frame = doc && doc.defaultView && doc.defaultView.frameElement
    } catch (e) {
      frame = null
    }
    return frame && frame.closest ? frame.closest(ADAPTER_FACTS.taskPointContainer) : null
  }

  // 「第一个未完成的可播单元」——定位动作与起播都以它为准
  function firstPlayableUnfinished() {
    return scopedTaskPoints().find(task => isPlayableUnfinished(task) &&
      !task.el.classList.contains(ADAPTER_FACTS.jobFinishedClass) && !locallyCompletedTasks.has(task.id)) || null
  }

  // 一张卡片会把它的全部任务点一次渲染出来，页面上同时躺着好几个媒体元素。
  // 先锁定本卡片第一个可播任务，再在该任务的播放器之间选择可用媒体。
  // ⚠️ 副作用（2026-09-28 真机实测）：因为「没播完」也参与打分，一条媒体播完后只要本卡片还有
  // 别的未完成任务点，这里就会选中**下一个**媒体——决策核心里 `media.ended` 那一支
  // （播完固定等 ADVANCE_DELAY_MS）实际上只在**本卡片最后一个可播任务点**播完时才走到。
  let ownedMedia = null
  let ownedMediaScope = null
  let ownedTaskId = null
  let ownedObjectId = null
  let ownedTaskElement = null
  let ownedCompletion = null
  let recoveryOwnerHint = null
  const locallyCompletedTasks = new Set()
  let confirmedMediaCourse = null
  let confirmedMediaChapter = null
  let observedUrlChapter = null
  const mediaScopes = new WeakMap()
  const taskScopes = new WeakMap()
  let recoveryMedia = new WeakSet()
  let recoveryTasks = new WeakMap()

  function currentMediaScope() {
    const tree = usableTree({ tree: currentTree() })
    const chapter = currentNodeOf(tree)?.id
    const fields = typeof location !== 'undefined' ? new URL(location.href).searchParams : null
    const urlChapter = fields?.get('chapterId') || fields?.get('chapterid') ||
      fields?.get('knowledgeid') || ''
    const course = studyContextKey()
    if (course !== confirmedMediaCourse) {
      confirmedMediaCourse = course
      confirmedMediaChapter = null
      observedUrlChapter = null
    }
    if (chapter) confirmedMediaChapter = chapter
    else if (!confirmedMediaChapter || urlChapter !== observedUrlChapter) {
      confirmedMediaChapter = urlChapter
    }
    observedUrlChapter = urlChapter
    const scope = course + '/' + confirmedMediaChapter
    if (scope !== ownedMediaScope) {
      // The tree can change before the old chapter's DOM disappears.
      if (ownedMedia && !ownedMedia.paused && typeof ownedMedia.pause === 'function') {
        try { ownedMedia.pause() } catch (e) { /* A detached player is already retired. */ }
      }
      ownedMedia = null
      ownedTaskId = null
      ownedObjectId = null
      ownedTaskElement = null
      ownedCompletion = null
      recoveryOwnerHint = null
      locallyCompletedTasks.clear()
      ownedMediaScope = scope
      taskPointCache = { at: 0, items: [] }
    }
    return scope
  }

  function belongsToScope(previous, scope, taskId) {
    return !previous || previous.scope === scope ||
      !!(taskId && previous.taskId && taskId !== previous.taskId)
  }

  function scopedTaskPoints() {
    const scope = currentMediaScope()
    return currentTaskPoints().filter(function (task) {
      if (recoveryTasks.has(task.el)) {
        if (recoveryTasks.get(task.el) === task.id) return false
        recoveryTasks.delete(task.el)
      }
      if (!belongsToScope(taskScopes.get(task.el), scope, task.id)) return false
      taskScopes.set(task.el, { scope, taskId: task.id })
      return true
    })
  }

  function findMedia(recoveryIdentity) {
    const scope = currentMediaScope()
    recoveryIdentity = recoveryIdentity || recoveryOwnerHint
    const endedOwner = ownedCompletion?.media || (ownedMedia?.ended ? ownedMedia : null)
    const candidates = []
    eachDocument(document, function (doc) {
      let all
      try {
        all = doc.querySelectorAll(MEDIA_SELECTOR)
      } catch (e) {
        return
      }
      for (let i = 0; i < all.length; i++) {
        const item = all[i]
        if (recoveryMedia.has(item)) continue
        const container = containingTaskPoint(item)
        const taskId = container ? jobIdOf(container) : null
        const previous = mediaScopes.get(item)
        if ((previous && previous.scope !== scope) ||
            (container && !belongsToScope(taskScopes.get(container), scope, taskId))) continue
        mediaScopes.set(item, { scope, taskId })
        if (container) {
          taskScopes.set(container, { scope, taskId })
          // A fresh player also confirms replacement of a reused task container.
          recoveryTasks.delete(container)
        }
        candidates.push(item)
      }
    })
    if (ownedCompletion) {
      const task = scopedTaskPoints().find(item => item.id === ownedCompletion.taskId)
      const marker = task?.el || ownedCompletion.taskElement
      if (!marker?.classList.contains(ADAPTER_FACTS.jobFinishedClass)) {
        return ownedCompletion.media
      }
      ownedCompletion = null
      ownedMedia = null
    }
    if (ownedMedia?.ended && ownedTaskId) {
      const task = scopedTaskPoints().find(item => item.id === ownedTaskId)
      const container = task?.el || ownedTaskElement || containingTaskPoint(ownedMedia)
      if (container && !container.classList.contains(ADAPTER_FACTS.jobFinishedClass)) {
        // End of the file is not the platform's task-completion receipt.
        // Keep the owner while its real task marker is pending; do not start
        // the next video and lose the previous task's reporting context.
        ownedCompletion = {
          media: ownedMedia, taskId: ownedTaskId, taskElement: container,
          key: mediaKey(ownedMedia), time: Number(ownedMedia.currentTime) || 0,
        }
        return ownedMedia
      }
    }
    if (ownedMedia && !ownedMedia.ended) {
      // A task can receive its completion badge before its video ends. Keep
      // the same real player until ended, even when another task scores higher.
      if (ownedMedia.isConnected !== false && candidates.includes(ownedMedia)) return ownedMedia
      const replacement = candidates.find(function (item) {
        const container = containingTaskPoint(item)
        const taskId = container ? jobIdOf(container) : null
        const objectId = item.getAttribute('data-objectid')
        return hasUsableSource(item) && ((ownedTaskId && taskId === ownedTaskId) ||
          (ownedObjectId && objectId === ownedObjectId))
      })
      if (replacement) {
        // A fresh DOM element is still the owned task. Carry its stable key
        // so the core retains the obligation to wait for real ended, even
        // when the platform already marked the task completed.
        replacement.__autoLessonKey = mediaKey(ownedMedia)
        ownedMedia = replacement
        ownedTaskElement = containingTaskPoint(replacement)
      }
      return replacement || null
    }
    ownedMedia = null
    const target = firstPlayableUnfinished()
    const unidentified = !target && candidates.length > 0 && hasUnidentifiedMediaTask()
    let best = null
    let bestScore = Infinity
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i]
      const container = containingTaskPoint(el)
      const recoveryMatch = recoveryIdentity?.scope === scope && (
        (recoveryIdentity.taskId && container && jobIdOf(container) === recoveryIdentity.taskId) ||
        (recoveryIdentity.objectId && el.getAttribute('data-objectid') === recoveryIdentity.objectId)
      )
      if (container && (!jobIdOf(container) ||
          ((container.classList.contains(ADAPTER_FACTS.jobFinishedClass) ||
            locallyCompletedTasks.has(jobIdOf(container))) &&
            el !== endedOwner && !recoveryMatch))) {
        // This scoring branch runs only when no unfinished real player is
        // already owned. Do not adopt a platform-autoplayed, pre-completed
        // video on entry and waste the visit replaying it. The ownership
        // guards above still finish a video whose badge changes mid-play.
        try { if (!el.paused && !el.ended) el.pause() } catch (e) {}
        continue
      }
      if ((!recoveryMatch && (unidentified || (target && container !== target.el))) || !hasUsableSource(el)) continue
      const score = (recoveryMatch ? 0 : 4) + (el.ended ? 2 : 0)
        + (el.tagName === 'AUDIO' || visible(el) ? 0 : 1) // <audio> 没有可见盒子
      if (score < bestScore) {
        best = el
        bestScore = score
      }
    }
    if (best === endedOwner && target) best = null
    if (!best && !target && endedOwner) best = endedOwner
    if (best === endedOwner && best?.ended) ownedMedia = best
    if (best && !best.ended && (best.currentTime > 0 || !best.paused ||
        (target && target.el === containingTaskPoint(best)))) {
      ownedMedia = best
      const container = containingTaskPoint(best)
      ownedTaskId = container ? jobIdOf(container) : null
      ownedObjectId = best.getAttribute('data-objectid')
      ownedTaskElement = container
    }
    return best
  }

  // 卡片：主文档里的切换器，同一时刻只有带 active 的那张把内容渲染进 iframe。
  // 事实上的卡片是 `li#dctN`（见 docs/sites），所以先按 id 收一遍，收不到才退回全部 li。
  function cardList() {
    let all = []
    try {
      all = Array.prototype.slice.call(document.querySelectorAll(ADAPTER_FACTS.cardSwitcher))
    } catch (e) {
      return []
    }
    const byId = all.filter(function (li) { return ADAPTER_FACTS.cardId.test(li.id) })
    return byId.length > 0 ? byId : all
  }

  function cardIndexOf(cards) {
    for (let i = 0; i < cards.length; i++) {
      if (cards[i].classList.contains(ADAPTER_FACTS.cardActiveClass)) return i
    }
    return -1
  }

  function isChapterQuizCard(card) {
    const label = String(card?.innerText || card?.textContent || '').replace(/\s+/g, '')
    return CHAPTER_QUIZ_CARD_LABEL.test(label)
  }

  function observeCard() {
    const cards = cardList()
    const active = cardIndexOf(cards)
    // 只有一张卡片（或压根没有切换器）：当前这张就是全部
    if (cards.length < 2) {
      return { active: 1, total: 1, chapterQuiz: cards.length === 1 && isChapterQuizCard(cards[0]) }
    }
    // 有切换器却认不出活动卡片：卡片层不可信，交给决策核心按「没找遍」处理（宁可停下也不跳）
    if (active < 0) return { active: 0, total: 0, chapterQuiz: false }
    return {
      active: active + 1,
      total: cards.length,
      chapterQuiz: isChapterQuizCard(cards[active]),
    }
  }

  // 切到指定的那张卡片（1 起算）。点在站点自己的 changeDisplayContent 入口上。
  // 目标卡片由决策核心按 spec 的顺序给出（从第 1 张卡片起）。
  function switchToCard(index) {
    const cards = cardList()
    const target = cards[index - 1]
    if (!target || !target.click) return
    if (target.classList.contains(ADAPTER_FACTS.cardActiveClass)) return
    target.click()
    taskPointCache = { at: 0, items: [] } // 卡片重渲染，缓存的元素引用立刻作废
  }

  // 把要播的任务点带到眼前。起播本身不需要点任何入口（实测直接 play() 即可，
  // 模块自己会上报），这里只是不让它一直在屏幕外播。
  function bringIntoView(el) {
    if (!el || !el.scrollIntoView) return
    try {
      el.scrollIntoView({ block: 'center' })
    } catch (e) {
      /* 老引擎不认 options，忽略 */
    }
  }

  // 「定位到第一个未完成的可播单元」：
  // 决策核心说切卡片（带 card 序号）就切过去；没说就说明可播单元在本卡片里，把它带到眼前。
  function locateNextPlayable(cardIndex) {
    if (cardIndex) {
      switchToCard(cardIndex)
      return
    }
    const target = firstPlayableUnfinished()
    if (target) bringIntoView(target.el)
  }

  // 章节树：拿整棵（见 docs/sites/xuexitong.md § 章节树与跳节点）。
  // 只返回纯数据 —— 元素不出这一层。拿不到（容器没了 / 一个节节点都没有）就返回 null，
  // 决策核心据此决定「先等它铺好」还是「回退到点下一节」。
  // 已完成（span.icon_Completed）与未完成（input.jobUnfinishCount）是**互斥**的两个标记，
  // 只有资料附件或空内容的节点两个都没有 —— 所以判据取后者（ADR 0010）。
  function readTree() {
    let items
    try {
      items = document.querySelectorAll(ADAPTER_FACTS.treeRoot + ' ' + ADAPTER_FACTS.treeNode)
    } catch (e) {
      return null
    }
    const nodes = []
    for (let i = 0; i < items.length; i++) {
      const el = items[i]
      if (!ADAPTER_FACTS.treeNodeId.test(el.id || '')) continue
      const countInput = el.querySelector(ADAPTER_FACTS.unfinishedCountInput)
      const labelEl = el.querySelector(ADAPTER_FACTS.treeLabel)
      const count = countInput ? Number(countInput.value) : NaN
      nodes.push({
        id: el.id.replace(/^cur/, ''),
        label: labelEl ? (labelEl.textContent || '').replace(/\s+/g, '') : el.id.replace(/^cur/, ''),
        count: isFinite(count) ? count : null,
        unfinished: !!countInput,
        current: el.classList.contains(ADAPTER_FACTS.treeActiveClass),
      })
    }
    return nodes.length > 0 ? { nodes: nodes } : null
  }

  // 「跳到指定节点」：点它自己的入口（`span.posCatalog_name` 的 onclick = `getTeacherAjax(...)`）。
  // 那是站点自己的跳转路径（局部刷新、脚本实例存活，见 docs/sites），脚本不自己拼 URL、不碰 location。
  function chapterEntry(nodeId) {
    if (!nodeId) return null
    const node = document.getElementById('cur' + nodeId)
    if (!node || node.isConnected === false) return null
    const entry = node.querySelector(ADAPTER_FACTS.treeJumpEntry)
    return entry && entry.isConnected !== false && typeof entry.click === 'function' ? entry : null
  }

  function jumpToNode(nodeId) {
    const entry = chapterEntry(nodeId)
    if (!entry) return
    entry.click()
    taskPointCache = { at: 0, items: [] } // #mainid 要换了，缓存的元素引用立刻作废
  }

  function mediaRecovery(chapterId) {
    if (!/^\d{1,30}$/.test(chapterId || '')) return null
    const entry = chapterEntry(chapterId)
    if (entry) return {
      kind: 'node',
      perform: function () {
        // Reopening a chapter can return to its first card and a different
        // task. Retire the old render before dropping its media ownership.
        recoveryOwnerHint = ownedMedia && !ownedMedia.ended ? {
          scope: ownedMediaScope, taskId: ownedTaskId, objectId: ownedObjectId,
        } : null
        eachDocument(document, function (doc) {
          for (const item of doc.querySelectorAll(MEDIA_SELECTOR)) recoveryMedia.add(item)
        })
        for (const task of scanTaskPoints()) recoveryTasks.set(task.el, task.id)
        if (ownedMedia && !ownedMedia.paused && typeof ownedMedia.pause === 'function') {
          try { ownedMedia.pause() } catch (e) {}
        }
        ownedMedia = null
        ownedTaskId = null
        ownedObjectId = null
        ownedTaskElement = null
        ownedCompletion = null
        taskPointCache = { at: 0, items: [] }
        entry.click()
        taskPointCache = { at: 0, items: [] }
      },
    }
    // Signed URLs belong to their original chapter. Never rewrite their
    // chapter or enc fields to manufacture a recovery URL.
    try {
      const url = new URL(location.href)
      const chapters = [...url.searchParams]
        .filter(function (field) { return /^(chapterid|knowledgeid)$/i.test(field[0]) })
        .map(function (field) { return field[1] })
      if (chapters.length && chapters.every(function (id) { return id === chapterId }) &&
          typeof location.reload === 'function') {
        return { kind: 'reload', perform: function () { location.reload() } }
      }
    } catch (e) {}
    return null
  }

  // 平台自己的「本节点待完成数」（含 PPT）。树拿不到时退回按类名找 —— 那条老路径只在
  // 回退到「下一节」时才用得上（ADR 0010）。
  function readNodeUnfinished(tree) {
    if (tree) {
      const current = tree.nodes.filter(function (n) { return n.current })[0]
      return current ? current.count : null
    }
    try {
      const input = document.querySelector('.' + ADAPTER_FACTS.treeActiveClass + ' ' +
        ADAPTER_FACTS.unfinishedCountInput)
      const value = input ? Number(input.value) : NaN
      return isFinite(value) ? value : null
    } catch (e) {
      return null
    }
  }

  // 「当前节点之后还有多少个任务点没完成（含 PPT）」—— 各节点计数之和，只用来展示（ADR 0010）
  function readRemainingUnfinished(tree) {
    if (!tree) return null
    let pastCurrent = false
    let total = 0
    for (let i = 0; i < tree.nodes.length; i++) {
      const node = tree.nodes[i]
      if (node.current) {
        pastCurrent = true
        continue
      }
      if (pastCurrent && node.count !== null) total += node.count
    }
    return total
  }

  function findInDocuments(selector, test) {
    let hit = null
    eachDocument(document, function (doc) {
      if (hit) return
      let all
      try {
        all = doc.querySelectorAll(selector)
      } catch (e) {
        return
      }
      for (let i = 0; i < all.length; i++) {
        if (test(all[i])) { hit = all[i]; return }
      }
    })
    return hit
  }

  // 每秒都要跑的几个查询，缓存一小段时间。元素一旦从文档里掉出去就立刻重查。
  function memo(fn, ttl) {
    let at = -Infinity
    let value = null
    const cached = function () {
      const now = Date.now()
      if (now - at >= ttl || (value && value.isConnected === false)) {
        value = fn()
        at = now
      }
      return value
    }
    cached.invalidate = function () { at = -Infinity; value = null }
    return cached
  }

  const PAGE_CANDIDATES = 'div, span, p, a, button, li'

  const findNextEntry = memo(function () {
    const byOnclick = findInDocuments('[onclick]', function (el) {
      return ADAPTER_FACTS.nextOnclick.test(el.getAttribute('onclick') || '') && visible(el)
    })
    if (byOnclick) return byOnclick
    return findInDocuments(PAGE_CANDIDATES, function (el) {
      const text = ownText(el)
      return text.length > 0 && text.length <= 12 && ADAPTER_FACTS.nextEntry.test(text) && visible(el)
    }) || null
  }, 1000)

  const findConfirmDialog = memo(function () {
    return findInDocuments(PAGE_CANDIDATES, function (el) {
      const text = shortText(el, 200)
      return !!text && ADAPTER_FACTS.confirmText.test(text) && visible(el)
    })
  }, 1000)

  function findConfirmNextButton(dialog) {
    const scope = dialog.parentElement || dialog
    const candidates = scope.querySelectorAll('a, div, span, button')
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i]
      const text = ownText(el)
      if (text.length > 0 && text.length <= 12 && ADAPTER_FACTS.nextEntry.test(text) && visible(el)) return el
    }
    return null
  }

  // 章节树一秒读一遍就够（节点数就是整门课的节点数）；决策与状态条共用这一份
  const currentTree = memo(readTree, 1000)

  const detectRiskControl = memo(function () {
    return !!findInDocuments(PAGE_CANDIDATES, function (el) {
      const text = shortText(el, 200)
      return !!text && ADAPTER_FACTS.riskControlText.test(text) && visible(el)
    })
  }, 1500)

  const detectFaceCapture = memo(function () {
    // 人脸抓拍的标记在上报参数里，先只扫 <script>，比整棵 DOM 便宜得多
    let marked = false
    eachDocument(document, function (doc) {
      for (const script of doc.querySelectorAll('script')) {
        if (ADAPTER_FACTS.faceCaptureEnc.test(script.textContent || '')) marked = true
      }
    })
    if (marked) return true
    const dialogSelector = 'dialog, [role="dialog"], [role="alertdialog"], .layui-layer, .ui-dialog'
    const candidates = PAGE_CANDIDATES + ', dialog, [role="dialog"], [role="alertdialog"]'
    return !!findInDocuments(candidates, function (el) {
      const text = shortText(el, 120)
      if (!text || !ADAPTER_FACTS.faceCaptureText.test(text) || !visible(el)) return false
      // Preserve the existing generic-word baseline; scope new phrases to prompts.
      if (/人脸抓拍|人脸识别/.test(text)) return true
      const view = el.ownerDocument && el.ownerDocument.defaultView
      if (view && view.getComputedStyle &&
          /^(hidden|collapse)$/.test(view.getComputedStyle(el).visibility)) return false
      // A visible wrapper can contain hidden prompt text; innerText excludes it.
      const rendered = typeof el.innerText === 'string' ? el.innerText.replace(/\s+/g, '') : text
      if (!ADAPTER_FACTS.faceCaptureText.test(rendered)) return false
      const dialog = el.closest && el.closest(dialogSelector)
      if (dialog && visible(dialog)) return true
      return /^人脸(?:信息采集|认证|验证)[：:。！!]?$/.test(rendered) ||
        /^(?:请(?:先)?(?:使用.*?)?)?采集人脸信息后继续学习[。！!]?$/.test(rendered)
    })
  }, 5000)

  let mediaSeq = 0

  // 同一个媒体元素的稳定标识。刻意不用 src/currentSrc —— 它们在加载中会变；
  // 也不能用 el.id —— 同一张卡片里 10 个播放器都叫 video_html5_api。
  function mediaKey(el) {
    if (!el.__autoLessonKey) {
      el.__autoLessonKey = el.getAttribute('data-objectid') || 'm' + (++mediaSeq)
    }
    return el.__autoLessonKey
  }

  function observeMedia() {
    const el = findMedia()
    if (!el) return null
    if (ownedCompletion && ownedCompletion.media === el) {
      // Preserve the already observed real ended event if the platform
      // temporarily removes or rebuilds this task's VIDEO/iframe.
      return {
        key: ownedCompletion.key, taskId: ownedCompletion.taskId,
        currentTime: ownedCompletion.time,
        paused: true, ended: true, failed: false, taskCompleted: false,
      }
    }
    // 没有可用源的元素不是「能播的媒体」：它是卡片里那个 src="" 的 AI 试听音频，
    // 或模块 iframe 还没渲染出播放器。当成 null 等真媒体出现，别拿它当故障或去起播。
    if (!hasUsableSource(el)) return null
    const container = containingTaskPoint(el)
    const task = scopedTaskPoints().find(item => item.el === container)
    return {
      key: mediaKey(el),
      taskId: task ? task.id : null,
      currentTime: Number(el.currentTime) || 0,
      paused: !!el.paused,
      ended: !!el.ended,
      // 只看 error：preload="none" 的播放器在还没开始加载时也会报
      // networkState=3（NETWORK_NO_SOURCE）而 error 为 null，那不是故障
      failed: !!el.error,
      taskCompleted: task
        ? container.classList.contains(ADAPTER_FACTS.jobFinishedClass) : undefined,
    }
  }

  function acknowledgeEndedTask(taskId, key) {
    const media = ownedCompletion?.media || ownedMedia
    if (!media || !media.ended || mediaKey(media) !== key || ownedTaskId !== taskId) return false
    const task = scopedTaskPoints().find(item => item.id === taskId)
    const container = task?.el || ownedTaskElement || containingTaskPoint(media)
    if (container && jobIdOf(container) !== taskId) return false
    if (!container?.classList.contains(ADAPTER_FACTS.jobFinishedClass)) {
      locallyCompletedTasks.add(taskId)
    }
    ownedCompletion = null
    ownedMedia = null
    ownedTaskId = null
    ownedObjectId = null
    ownedTaskElement = null
    taskPointCache = { at: 0, items: [] }
    return true
  }

  function studyContextKey() {
    try {
      const url = new URL(location.href)
      const fields = new Map([...url.searchParams].map(function (entry) {
        return [entry[0].toLowerCase(), entry[1]]
      }))
      const course = fields.get('courseid')
      const classroom = fields.get('clazzid') || fields.get('classid')
      if (/^\d{1,30}$/.test(course || '') && /^\d{1,30}$/.test(classroom || '')) {
        return url.hostname + '/' + course + '/' + classroom
      }
    } catch (e) {}
    return null
  }

  function studyCourseId() {
    try {
      const url = new URL(location.href)
      const fields = new Map([...url.searchParams].map(function (entry) {
        return [entry[0].toLowerCase(), entry[1]]
      }))
      const course = fields.get('courseid')
      return /^\d{1,32}$/.test(course || '') ? course.replace(/^0+(?=\d)/, '') : null
    } catch (e) {
      return null
    }
  }

  function observe(freshRisk) {
    if (freshRisk) {
      detectRiskControl.invalidate()
      detectFaceCapture.invalidate()
    }
    const taskPoints = scopedTaskPoints().map(function (t) {
      return { id: t.id, kind: t.kind, completed: t.completed }
    })
    return {
      now: Date.now(),
      contextKey: studyContextKey(),
      userStopped: false, // 由驱动循环覆盖
      focus: { lost: !document.hasFocus() },
      page: {
        hasNext: !!findNextEntry(),
        confirmDialogVisible: !!findConfirmDialog(),
        riskControlWarning: detectRiskControl(),
        faceCaptureRequired: detectFaceCapture(),
        unidentifiedMediaTask: hasUnidentifiedMediaTask(),
      },
      card: observeCard(),
      tree: currentTree(),
      taskPoints: taskPoints,
      media: observeMedia(),
    }
  }

  function attemptPlay(el) {
    if (!el || !el.play) return
    const container = containingTaskPoint(el)
    if (container) bringIntoView(container)
    try {
      const result = el.play()
      if (result && typeof result.catch === 'function') result.catch(function () {})
    } catch (e) { /* A failed play request stays in the current retry incident. */ }
  }

  // 「继续」按钮与自动续播共用同一件事：对当前媒体按一次播放。
  // 仍然只碰这一个媒体 —— 不改时间轴、不动上报字段（ADR 0002 的边界不动）。
  function playOnce(requireUnfinishedTask) {
    const media = findMedia()
    if (requireUnfinishedTask) {
      // A newly rendered player can arrive before the observed task list.
      const container = media && containingTaskPoint(media)
      const kind = container && classifyTaskPoint(container)
      if (!container || !jobIdOf(container) ||
          container.classList.contains(ADAPTER_FACTS.jobFinishedClass) ||
          (kind !== KIND.VIDEO && kind !== KIND.AUDIO)) return
    }
    if (media && hasUsableSource(media) && media.paused && !media.ended) attemptPlay(media)
  }

  // 适配层对外的全部能力。驱动循环只认这几个，自己一行都不碰目标站点的 DOM。
  const adapter = {
    isStudyPage: function () {
      if (typeof location === 'undefined') return false
      if (!/(?:^|\.)chaoxing\.com$|^mooc1\.xuexitong\.com$/.test(location.hostname)) return false
      if (/\/mycourse\/(studentstudy|studentstudycourse)/.test(location.pathname)) return true
      return !!findNextEntry()
    },

    observe: observe,
    mediaRecovery: mediaRecovery,
    resetRecovery: function () {
      recoveryMedia = new WeakSet()
      recoveryTasks = new WeakMap()
      taskPointCache = { at: 0, items: [] }
    },
    ownedUnendedMediaKey: function () {
      // Scope changes and genuine ended retire ownership in findMedia. Keep
      // this live obligation even if its replacement DOM is briefly absent.
      return ownedMedia && !ownedMedia.ended ? mediaKey(ownedMedia) : null
    },
    ownedMediaIdentity: function () {
      if (!ownedMedia || ownedMedia.ended) return null
      return { scope: ownedMediaScope, key: mediaKey(ownedMedia),
        taskId: ownedTaskId, objectId: ownedObjectId }
    },
    restoreRecoveryOwner: function (identity) {
      if (!identity || identity.scope !== currentMediaScope()) return false
      const media = findMedia(identity)
      if (!media || media.ended || !hasUsableSource(media)) return false
      const container = containingTaskPoint(media)
      const taskId = container ? jobIdOf(container) : null
      const objectId = media.getAttribute('data-objectid')
      if (!((identity.taskId && identity.taskId === taskId) ||
          (identity.objectId && identity.objectId === objectId))) return false
      media.__autoLessonKey = identity.key
      ownedMedia = media
      ownedMediaScope = identity.scope
      ownedTaskId = taskId
      ownedObjectId = objectId
      ownedTaskElement = container
      recoveryOwnerHint = null
      return true
    },

    // 进度是**当前卡片**的 x/y（DOM 里只有这一张卡片的任务点），另加平台自己给的计数：
    //   · 树拿得到 → 「后面还有 M 个任务点未完成（含 PPT）」（当前节点之后各节点之和，ADR 0010）
    //   · 树拿不到 → 退回「本节点未完成 N（含 PPT）」
    // 两个数都含 PPT、不会归零，所以都不写成「还剩 N 个要做」。
    // memory 只用来读 pending 那条倒计时（唯一来源在决策核心，适配层不自己算时限）
    progressText: function (memory) {
      const points = scopedTaskPoints()
      const card = observeCard()
      const tree = currentTree()
      const parts = []
      if (points.length === 0) {
        parts.push('本卡片无任务点')
      } else {
        const done = points.filter(function (t) {
          return t.platformCompleted === undefined ? t.completed : t.platformCompleted
        }).length
        parts.push('本卡片 ' + done + '/' + points.length)
        const locallyCompletedCount = points.filter(t => locallyCompletedTasks.has(t.id)).length
        if (locallyCompletedCount > 0) {
          parts.push('本轮已按完整播放继续 ' + locallyCompletedCount + ' 项')
        }
      }
      if (card.total > 1) parts.push('卡片 ' + card.active + '/' + card.total)
      const remaining = readRemainingUnfinished(tree)
      if (remaining !== null) parts.push('后面还有 ' + remaining + ' 个任务点未完成（含 PPT）')
      else {
        const nodeUnfinished = readNodeUnfinished(tree)
        if (nodeUnfinished !== null) parts.push('本节点未完成 ' + nodeUnfinished + '（含 PPT）')
      }
      const media = findMedia()
      const playing = media && media.duration && isFinite(media.duration)
      if (playing) {
        const remain = Math.max(0, Math.floor(media.duration - media.currentTime))
        parts.push(Math.floor(media.currentTime) + '/' + Math.floor(media.duration) + 's')
        if (remain > 0) parts.push('还剩 ' + remain + 's')
      }
      const countdown = pendingText(memory)
      if (countdown) parts.push(countdown)
      return parts.join('　|　')
    },

    perform: function (action, observedMedia) {
      switch (action.kind) {
        case ACTION.ACKNOWLEDGE_ENDED_TASK:
          return acknowledgeEndedTask(action.taskId, action.mediaKey)
        case ACTION.START:
          attemptPlay(findMedia())
          return
        case ACTION.AUTO_RESUME:
          if (findMedia()?.error) attemptPlay(findMedia())
          else playOnce()
          return
        case ACTION.RECOVER_STALLED: {
          const media = findMedia()
          if (!media || media.ended || !hasUsableSource(media)) return false
          // The live player can recover while this tick renders its status.
          // Discard that stale retry instead of touching a progressing player.
          if (observedMedia && (mediaKey(media) !== observedMedia.key ||
              media.currentTime !== observedMedia.currentTime)) return false
          attemptPlay(media)
          return true
        }
        case ACTION.OPEN_TASK_POINT:
          locateNextPlayable(action.card)
          return
        case ACTION.JUMP_NODE:
          jumpToNode(action.nodeId)
          return
        case ACTION.ADVANCE: {
          const entry = findNextEntry()
          if (entry && entry.click) entry.click()
          return
        }
        case ACTION.CONFIRM_ADVANCE: {
          const dialog = findConfirmDialog()
          const button = dialog && findConfirmNextButton(dialog)
          if (button && button.click) button.click()
          return
        }
        default:
          return
      }
    },

    // 「继续」是人的动作：对当前媒体按一次播放。
    playOnce: playOnce,
    pause: function () {
      const media = findMedia()
      const scope = currentMediaScope()
      const targets = new Set(media ? [media] : [])
      eachDocument(document, function (doc) {
        for (const item of doc.querySelectorAll(MEDIA_SELECTOR)) {
          if (!item.paused && mediaScopes.get(item)?.scope === scope) targets.add(item)
        }
      })
      for (const item of targets) {
        try { if (typeof item.pause === 'function') item.pause() } catch (e) {}
      }
    },
    pauseForQuiz: function () {
      const scope = currentMediaScope()
      const playing = []
      eachDocument(document, function (doc) {
        for (const media of doc.querySelectorAll(MEDIA_SELECTOR)) {
          if (!media.paused && !media.ended) {
            if (hasUsableSource(media) && mediaScopes.get(media)?.scope === scope &&
                !recoveryMedia.has(media)) playing.push(media)
            try { media.pause() } catch (e) {}
          }
        }
      })
      // A user may have started a different valid task while the old owner was
      // paused. Keep that actual player as the owner through review and resume.
      if (playing.length === 1 && ownedMedia !== playing[0]) {
        ownedMedia = playing[0]
        const container = containingTaskPoint(ownedMedia)
        ownedTaskId = container ? jobIdOf(container) : null
        ownedObjectId = ownedMedia.getAttribute('data-objectid')
        ownedTaskElement = container
        ownedCompletion = null
        ownedMediaScope = scope
      }
    },
  }

  // ============================================================
  // 状态条（Shadow DOM 隔离，不碰站点样式）
  // ============================================================
  // 文案里的时限一律由常量拼 —— 手写的数字迟早与常量对不上（「文案说 20 秒、代码等 30 秒」）
  function secs(ms) {
    return Math.round(ms / 1000)
  }

  const REASON_TEXT = {
    userStopped: '你停止了脚本',
    loginRiskControl: '检测到多端登录风控警告，已停下 —— 请只保留一个设备在线',
    faceCaptureCourse: '这门课需要人脸验证，播放已暂停',
    mediaNotFound: '一直没找到可播的视频/音频元素，等了 ' + secs(C.UNREADY_TIMEOUT_MS) +
      ' 秒也没有，已停下 —— 可能是任务点结构变了、卡片层认不出来，或跳节点没生效',
    treeUnfinishedNotFound: '章节树说本节点还有未完成，脚本扫遍全部卡片却一个未完成任务点都没看到，' +
      '又等了 ' + secs(C.TREE_RECHECK_GRACE_MS) + ' 秒复查仍是如此 —— 判定不可信（多半是任务点的容器变了），已停下',
    mediaIncompleteConfirm: '平台弹出了「还有任务点未完成」，但脚本还没把本节点的可播任务点找完/播完 —— 判断不可信，脚本不替你确认',
    taskIdentificationTimeout: '平台未提供剩余视频或音频的任务编号，已暂停章节推进，请检查该任务',
    taskConfirmationUnidentified: '视频已播完，但平台任务编号未识别；已停止自动推进，请检查当前任务',
    dialogWithoutUnfinished: '平台弹出「还有任务点未完成」，但脚本扫遍本节点却一个未完成任务点都没看到 —— 判定不可信，已停下',
    mediaLoadFailed: '视频/音频加载失败',
    focusLostPause: '窗口失去焦点后播放被暂停',
    manualPause: '播放被暂停了',
    stalled: '播放卡住了（进度 ' + secs(C.STALL_TIMEOUT_MS) + ' 秒不前进），已停下',
    playbackRefused: '浏览器尚未允许自动播放',
    courseCompleted: '当前章节树全部任务点已完成，脚本已停止',
    scanFinishedWithUnfinished: '可检查的视频节点已处理完，但仍有非视频或未识别任务点，已停下',
    scanFinishedUnverified: '已到当前章节树末尾，但无法证明全课完成，已停下',
    running: '正在运行',
  }

  // 倒计时的措辞：到期会「动手」的用「N 秒后…」，到期会「停下」的用「再等 N 秒…」——
  // 两类必须一眼分得开，否则「还剩 4 秒」到底是动手还是放弃都得猜
  const PENDING_TEXT = {
    [PENDING.EMPTY_CARD]: function (s) { return s + ' 秒后跳过本卡片' },
    [PENDING.TREE_NOT_READY]: function (s) { return s + ' 秒后改用「下一节」推进' },
    // 下次推进是「跳到某个节点」时就把它的短号报出来，否则只说继续推进（ADR 0010）
    [PENDING.ADVANCE_DELAY]: function (s, p) {
      return p.label ? s + ' 秒后跳到 ' + p.label : s + ' 秒后继续推进'
    },
    [PENDING.ADVANCE_COOLDOWN]: function (s) { return s + ' 秒后重试跳转' },
    [PENDING.UNREADY]: function (s) { return '再等 ' + s + ' 秒没动静就停下' },
    [PENDING.MEDIA_LOADING]: function (s, p) {
      return p.grace ? '等待播放器加载，' + s + ' 秒后尝试恢复当前章节'
        : '播放器加载较慢，正在持续检查并等待恢复'
    },
    [PENDING.TASK_CONFIRMATION]: function (s) {
      return '视频已播完，等待平台确认任务完成；' + s + ' 秒后按完整播放继续'
    },
    [PENDING.TASK_IDENTIFICATION]: function (s) {
      return '等待平台提供媒体任务编号，' + s + ' 秒后暂停章节推进'
    },
    [PENDING.CHAPTER_CONFIRMATION]: function () {
      return '当前章节仍有未确认的任务，正在重新检查，不提前跳章'
    },
    [PENDING.AUTO_RESUME]: function (s, p) {
      return s + ' 秒后自动续播（本轮第 ' + p.attempt + ' 次）'
    },
    [PENDING.STALLED]: function (s) { return '再等 ' + s + ' 秒没进度就自动恢复' },
    [PENDING.STALL_RECOVERY]: function (s, p) {
      return p.confirming ? '已恢复进度，正在确认播放'
        : '播放卡顿，' + s + ' 秒后重试（第 ' + p.attempt + ' 次）'
    },
    // 放弃类：到期仍不一致就停 —— 措辞与「再等 N 秒仍没恢复就停下」同款
    [PENDING.TREE_UNFINISHED_MISMATCH]: function (s) { return '再等 ' + s + ' 秒复查章节树（仍不一致就停下）' },
  }

  // 一个 tick 里只登记一条等待（决策核心保证），这里只负责把它翻成一句话
  function pendingText(memory) {
    const pending = memory && memory.pending
    if (!pending) return ''
    const template = PENDING_TEXT[pending.kind]
    if (!template) return ''
    const remain = Math.ceil((pending.dueAt - Date.now()) / 1000)
    // 第二个入参是整条 pending：用来拼本轮次数等信息。
    return template(remain > 0 ? remain : 0, pending)
  }

  function createStatusBar() {
    let host = null
    let shadow = null
    let textEl = null
    let stopButton = null
    let resumeButton = null

    function mount() {
      if (host && host.isConnected) return
      host = document.createElement('div')
      host.id = 'auto-lesson-status-host'
      host.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;'
      shadow = host.attachShadow({ mode: 'open' })
      shadow.innerHTML =
        '<style>' +
        '.bar{font:14px/1.5 -apple-system,"Microsoft YaHei",sans-serif;color:#fff;' +
        'background:rgba(20,22,26,.92);border-radius:8px;padding:10px 12px;max-width:340px;' +
        'box-shadow:0 4px 16px rgba(0,0,0,.3)}' +
        '.title{font-weight:600;margin-bottom:4px}' +
        '.row{margin-top:6px;display:flex;gap:8px;flex-wrap:wrap}' +
        'button{font:inherit;color:#fff;background:#3a3f47;border:0;border-radius:5px;' +
        'padding:3px 10px;cursor:pointer}button:hover{background:#4b515b}' +
        '</style>' +
        '<div class="bar"><div class="title">学习通 · 自动播放下一节</div>' +
        '<div class="text"></div><div class="row"></div></div>'
      const row = shadow.querySelector('.row')
      stopButton = document.createElement('button')
      stopButton.textContent = '停止'
      stopButton.addEventListener('click', function () { controller.stop() })
      resumeButton = document.createElement('button')
      resumeButton.textContent = '继续'
      resumeButton.addEventListener('click', function () { controller.resume() })
      row.appendChild(stopButton)
      row.appendChild(resumeButton)
      textEl = shadow.querySelector('.text')
      document.body.appendChild(host)
    }

    // spec 只要求「停下时给恢复入口」：跑的时候只给「停止」，停下才给「继续」
    function render(text, stopped) {
      mount()
      if (textEl.textContent !== text) textEl.textContent = text
      resumeButton.style.display = stopped ? '' : 'none'
      stopButton.style.display = stopped ? 'none' : ''
    }

    return { render: render }
  }

  // ============================================================
  // 驱动循环 —— 唯一的副作用来源
  // ============================================================
  function memoryFromScans(observation, entries) {
    const fresh = initialMemory()
    fresh.contextKey = observation.contextKey
    // Missing directory entries can still be loading. Only the scope, rather
    // than a partial DOM snapshot, determines which saved records belong here.
    fresh.nodeScans = entries
    fresh.scanRestorePending = true
    fresh.nodeId = currentNodeOf(usableTree(observation))?.id || null
    // Decide first checks risk and live media, then restores matching coverage.
    return fresh
  }

  const controller = {
    memory: initialMemory(),
    stopped: !!playbackControl?.reason(),
    reason: playbackControl?.reason() || null,
    stoppedByUser: playbackControl?.reason() === STOP_REASON.USER_STOPPED,
    progress: '',
    timer: null,
    bar: createStatusBar(),
    scope: playbackControl?.scope() || null,
    recovery: null,
    terminalObservation: null,
    videoQuizWaiting: false,
  }

  function returnObservation(observation) {
    // Keep the terminal decision bound to the content that produced it. A
    // delayed task/player/tree render or media progress invalidates an exit.
    return JSON.stringify({
      contextKey: observation.contextKey,
      page: observation.page, card: observation.card, tree: observation.tree,
      taskPoints: observation.taskPoints, media: observation.media,
    })
  }

  function notifyCourseNavigation(reason) {
    if (!NAVIGATION_ADVANCE_REASONS.has(reason)) return
    const navigation = globalThis.__afkCourseNavigation
    if (!navigation || typeof navigation.advance !== 'function') return
    try {
      const result = navigation.advance(reason, {
        playbackStopped: true,
        playbackStopReason: reason,
      })
      if (result && typeof result.catch === 'function') result.catch(function () {})
    } catch (e) {}
  }

  globalThis.__afkPlaybackRuntime = Object.freeze({
    status: function () {
      return {
        playbackStopped: controller.stopped === true,
        playbackStopReason: controller.reason || null,
        courseId: studyCourseId(),
      }
    },
    returnAllowed: function (reason) {
      if (!NAVIGATION_ADVANCE_REASONS.has(reason) ||
          controller.stopped !== true || controller.reason !== reason ||
          controller.stoppedByUser || globalThis.__afkHomeworkPending === true ||
          playbackControl?.reason() || controller.terminalObservation === null) return false
      try {
        taskPointCache = { at: 0, items: [] }
        currentTree.invalidate()
        const current = adapter.observe(true)
        return !current.page.riskControlWarning && !current.page.faceCaptureRequired &&
          returnObservation(current) === controller.terminalObservation
      } catch (e) { return false }
    },
    faceRequired: function () {
      try { return adapter.observe(true).page.faceCaptureRequired === true } catch (e) { return false }
    },
    quizAllowed: function () {
      if (controller.stopped || controller.stoppedByUser || playbackControl?.reason() ||
          globalThis.__afkCoursePolicy?.isExcluded() === true) return false
      try {
        const observation = adapter.observe(true)
        return !observation.page.riskControlWarning && !observation.page.faceCaptureRequired
      } catch (e) { return false }
    },
    resumeFaceReentry: function () {
      if (controller.stopped === true &&
          controller.reason === STOP_REASON.FACE_CAPTURE_COURSE &&
          playbackControl?.reason() === STOP_REASON.FACE_CAPTURE_COURSE) {
        // The navigation module only invokes this after the worker confirms
        // the selected return attempt. resume observes the actual page again.
        controller.resume()
        return controller.stopped !== true
      }
      return false
    },
  })

  function tick() {
    if (controller.stopped) return
    const currentScope = playbackControl?.scope() || null
    if (currentScope !== controller.scope) {
      controller.scope = currentScope
      const saved = playbackControl?.reason()
      if (saved) {
        controller.stopped = true
        controller.stoppedByUser = saved === STOP_REASON.USER_STOPPED
        controller.reason = saved
        if (controller.timer) clearInterval(controller.timer)
        controller.timer = null
        adapter.pause()
        controller.bar.render(REASON_TEXT[saved], true)
        return
      }
    }
    if (globalThis.__afkCoursePolicy?.isExcluded() === true) {
      controller.bar.render('当前课程已跳过', true)
      return
    }
    let observation
    try {
      observation = adapter.observe(globalThis.__afkVideoQuizPending === true ||
        controller.videoQuizWaiting)
    } catch (e) {
      return
    }
    observation.userStopped = controller.stoppedByUser

    if (observation.contextKey && observation.contextKey !== controller.memory.contextKey &&
        observation.contextKey === playbackControl?.scope()) {
      controller.memory = memoryFromScans(observation, playbackControl.loadScans())
    }
    if (controller.videoQuizWaiting && globalThis.__afkVideoQuizPending !== true) {
      // Quiz review owns the pause. Keep scan/navigation evidence while giving
      // media timing a fresh start after the reviewed submission is resolved.
      controller.videoQuizWaiting = false
      controller.memory = Object.assign({}, controller.memory, {
        lastSample: null, resume: null, stallRecovery: null, pending: null, endedAt: null,
        unreadySince: null, mediaLoading: null, emptyCardSince: null, treeUnreadySince: null,
      })
    }
    let result = decide(observation, controller.memory)
    if (globalThis.__afkVideoQuizPending === true &&
        !(result.action.kind === ACTION.STOP &&
          [STOP_REASON.USER_STOPPED, STOP_REASON.LOGIN_RISK_CONTROL,
            STOP_REASON.FACE_CAPTURE_COURSE].includes(result.action.reason))) {
      controller.videoQuizWaiting = true
      adapter.pauseForQuiz()
      controller.bar.render('视频随堂题处理中，等待检查与提交结果', false)
      return
    }
    if (result.action.kind === ACTION.RECOVER_MEDIA) {
      // A recovery is a new navigation. Recheck risk and the live chapter
      // before either reserving its budget or invoking a platform entry.
      try { observation = adapter.observe(true) } catch (e) { return }
      observation.userStopped = controller.stoppedByUser
      result = decide(observation, controller.memory)
    }
    if (controller.recovery) {
      const pending = controller.recovery
      const priorityStop = result.action.kind === ACTION.STOP &&
        [STOP_REASON.USER_STOPPED, STOP_REASON.LOGIN_RISK_CONTROL,
          STOP_REASON.FACE_CAPTURE_COURSE].includes(result.action.reason)
      const changed = observation.contextKey !== pending.course ||
        (confirmedMediaChapter && confirmedMediaChapter !== pending.chapter)
      if (!priorityStop && !changed && observation.media && pending.mediaOwner &&
          adapter.restoreRecoveryOwner(pending.mediaOwner)) {
        // Reopening does not turn an early completion badge into real ended.
        // Only the same task/object can inherit the unfinished obligation.
        try { observation = adapter.observe(true) } catch (e) { return }
        observation.userStopped = controller.stoppedByUser
        controller.memory = Object.assign({}, controller.memory, {
          mediaKey: observation.media?.key || pending.mediaOwner.key,
          awaitingMediaEnd: true, endedAt: null, lastSample: null,
        })
        result = decide(observation, controller.memory)
      }
      const onlyNonMediaTasks = observation.taskPoints.length > 0 &&
        observation.taskPoints.every(function (task) {
          return task.kind !== KIND.VIDEO && task.kind !== KIND.AUDIO
        })
      // A video task shell can render long before its actual player. Keep
      // waiting through that shell; document-only cards must still be scanned.
      if (priorityStop || changed || observation.media || onlyNonMediaTasks) {
        // A stop interrupts recovery, but must not discard the obligation
        // that an explicit Continue still needs to restore on this chapter.
        if (!priorityStop) controller.recovery = null
      } else if (observation.now < pending.dueAt) {
        if (result.action.kind === ACTION.OPEN_TASK_POINT) {
          adapter.perform(result.action)
          controller.memory = Object.assign({}, controller.memory, {
            lastAction: result.memory.lastAction,
          })
          controller.recovery = Object.assign({}, pending, {
            fallbackMemory: Object.assign({}, pending.fallbackMemory || controller.memory, {
              lastAction: result.memory.lastAction,
            }),
          })
        }
        controller.bar.render('正在等待当前章节重新加载视频或任务点', false)
        return
      } else {
        // A same-chapter click can fail asynchronously. Release its retired
        // render and resume the existing incident instead of exhausting it.
        adapter.resetRecovery()
        try { observation = adapter.observe(true) } catch (e) { return }
        if (observation.media && pending.mediaOwner &&
            adapter.restoreRecoveryOwner(pending.mediaOwner)) {
          try { observation = adapter.observe(true) } catch (e) { return }
        }
        observation.userStopped = controller.stoppedByUser
        const fallback = pending.fallbackMemory || controller.memory
        const actualLastAction = controller.memory.lastAction
        const lastAction = actualLastAction &&
          (!fallback.lastAction || actualLastAction.at >= fallback.lastAction.at)
          ? actualLastAction : fallback.lastAction
        controller.memory = Object.assign({}, fallback, {
          unreadySince: null, lastSample: null, lastAction,
        })
        if (controller.memory.resume) {
          controller.memory.resume = Object.assign({}, controller.memory.resume, {
            lastAt: observation.now, progressSince: null, progressTime: null, failedSince: null,
          })
        }
        if (controller.memory.stallRecovery) {
          controller.memory.stallRecovery = Object.assign({}, controller.memory.stallRecovery, {
            lastAt: observation.now, progressSince: null, progressTime: null, failedSince: null,
          })
        }
        result = decide(observation, controller.memory)
        const blocked = result.action.kind === ACTION.STOP &&
          [STOP_REASON.USER_STOPPED, STOP_REASON.LOGIN_RISK_CONTROL,
            STOP_REASON.FACE_CAPTURE_COURSE].includes(result.action.reason)
        if (!blocked && !observation.media && observation.contextKey === pending.course) {
          controller.recovery = Object.assign({}, pending, {
            fallbackMemory: controller.memory, dueAt: observation.now + C.UNREADY_TIMEOUT_MS,
          })
          if (result.action.kind === ACTION.OPEN_TASK_POINT) {
            adapter.perform(result.action)
            controller.memory = Object.assign({}, controller.memory, {
              lastAction: result.memory.lastAction,
            })
            controller.recovery = Object.assign({}, controller.recovery, {
              fallbackMemory: Object.assign({}, controller.memory),
            })
          }
          controller.bar.render('正在等待当前章节重新交出播放器，将继续检查', false)
          return
        }
        controller.recovery = null
      }
    }
    const homeworkHoldAction = [ACTION.OPEN_TASK_POINT, ACTION.JUMP_NODE, ACTION.ADVANCE,
      ACTION.CONFIRM_ADVANCE, ACTION.RECOVER_MEDIA].includes(result.action.kind)
    const homeworkHoldStop = result.action.kind === ACTION.STOP &&
      [STOP_REASON.COURSE_COMPLETED, STOP_REASON.SCAN_FINISHED_WITH_UNFINISHED,
        STOP_REASON.SCAN_FINISHED_UNVERIFIED, STOP_REASON.MEDIA_LOAD_FAILED].includes(result.action.reason)
    if (globalThis.__afkHomeworkPending === true && (homeworkHoldAction || homeworkHoldStop)) {
      // The proposed action has not been performed. In particular, do not
      // remember a jumpRequested for a navigation held by the homework gate.
      controller.progress = adapter.progressText(null)
      controller.bar.render('章末习题处理中，等待 Codex 完成检查', false)
      return
    }
    if (result.memory.contextKey === playbackControl?.scope() &&
        result.memory.nodeScans !== controller.memory.nodeScans) {
      playbackControl?.saveScans(result.memory.nodeScans)
    }
    const previousMemory = controller.memory
    controller.memory = result.memory
    // 进度条读的是**判定之后**的记忆：这样倒计时不会慢一拍，
    // 停下时 pending 已被清掉，所以停止文案后面不会挂一条倒计时
    controller.progress = adapter.progressText(controller.memory)

    if (result.action.kind === ACTION.RECOVER_MEDIA) {
        const chapter = currentNodeOf(usableTree(observation))?.id ||
          (confirmedMediaCourse === studyContextKey() ? confirmedMediaChapter : null)
        const recovery = adapter.mediaRecovery(chapter)
        const mediaOwner = adapter.ownedMediaIdentity()
        if (recovery && playbackControl?.reserveMediaReload(chapter)) {
          try {
            recovery.perform()
            if (recovery.kind === 'node') {
              // Same-chapter navigation keeps this driver alive. Give the
              // new cards a fresh scan without inheriting the old task owner.
              controller.memory = resetNodeMemory(controller.memory, chapter)
              controller.recovery = {
                course: observation.contextKey, chapter,
                dueAt: observation.now + C.UNREADY_TIMEOUT_MS,
                fallbackMemory: result.memory,
                mediaOwner: result.memory.awaitingMediaEnd ? mediaOwner : null,
              }
            }
            controller.bar.render('视频资源加载失败，正在恢复当前章节', false)
            return
          } catch (e) {
            adapter.resetRecovery()
          }
        }
        adapter.perform({ kind: ACTION.AUTO_RESUME })
        controller.bar.render('视频资源仍在加载，将继续自动续播　' + controller.progress, false)
        return
    }
    if (result.action.kind === ACTION.STOP) {
      controller.stopped = true
      controller.reason = result.action.reason
      controller.terminalObservation = returnObservation(observation)
      if ([STOP_REASON.LOGIN_RISK_CONTROL, STOP_REASON.FACE_CAPTURE_COURSE].includes(result.action.reason)) {
        playbackControl?.stop(result.action.reason)
        adapter.pause()
      }
      if (controller.timer) clearInterval(controller.timer)
      controller.timer = null
      controller.bar.render(REASON_TEXT[result.action.reason] + '　' + controller.progress, true)
      notifyCourseNavigation(result.action.reason)
      return
    }

    if (adapter.perform(result.action, observation.media) === false) {
      // An obsolete stall proposal was never attempted. Keep both its counter
      // and retry deadline unspent; the next tick observes the actual player.
      controller.memory = previousMemory
      controller.progress = adapter.progressText(controller.memory)
    }
    controller.bar.render(REASON_TEXT.running + '　' + controller.progress)
  }

  controller.stop = function () {
    playbackControl?.stop(STOP_REASON.USER_STOPPED)
    controller.stoppedByUser = true
    controller.stopped = true
    if (controller.timer) clearInterval(controller.timer)
    controller.timer = null
    adapter.pause()
    // 停下后的文案不带倒计时：上一次 tick 存下来的那条已经不作数了，重算一遍
    controller.progress = adapter.progressText(null)
    controller.bar.render(REASON_TEXT.userStopped + '　' + controller.progress, true)
  }

  // Continue keeps completed scan evidence, resets timers, and only resumes
  // media that the core still owns or identifies as unfinished.
  controller.resume = function () {
    if (globalThis.__afkCoursePolicy?.isExcluded() === true) return
    let snapshot
    try { snapshot = adapter.observe(true) } catch (e) { return }
    if (snapshot.page.riskControlWarning || snapshot.page.faceCaptureRequired) {
      const reason = snapshot.page.riskControlWarning
        ? STOP_REASON.LOGIN_RISK_CONTROL : STOP_REASON.FACE_CAPTURE_COURSE
      playbackControl?.stop(reason)
      controller.stopped = true
      controller.reason = reason
      controller.stoppedByUser = false
      adapter.pause()
      controller.bar.render(REASON_TEXT[reason], true)
      return
    }
    adapter.resetRecovery()
    // A repaired player can have been quarantined by chapter recovery.
    try { snapshot = adapter.observe() } catch (e) { return }
    const interruptedRecovery = controller.recovery
    const recoveryMatches = interruptedRecovery &&
      interruptedRecovery.course === snapshot.contextKey &&
      (currentNodeOf(usableTree(snapshot))?.id || confirmedMediaChapter) === interruptedRecovery.chapter
    const interruptedOwner = recoveryMatches ? interruptedRecovery.mediaOwner : null
    const restoredRecoveryOwner = interruptedOwner && snapshot.media &&
      adapter.restoreRecoveryOwner(interruptedOwner)
    if (restoredRecoveryOwner) {
      try { snapshot = adapter.observe() } catch (e) { return }
    }
    playbackControl?.resume()
    controller.recovery = null
    controller.scope = playbackControl?.scope() || null
    controller.stoppedByUser = false
    controller.stopped = false
    controller.reason = null
    const previous = controller.memory
    const sameCourse = previous.contextKey === snapshot.contextKey
    const fresh = memoryFromScans(snapshot,
      sameCourse ? previous.nodeScans : (playbackControl?.loadScans() || []))
    const ownedKey = adapter.ownedUnendedMediaKey()
    if (sameCourse && (!usableTree(snapshot) || previous.nodeId === fresh.nodeId) &&
        previous.awaitingMediaEnd && ownedKey && previous.mediaKey === ownedKey) {
      // The badge may precede real ended. A same-task replacement inherits
      // its stable key from the adapter, even when it restarts at zero.
      fresh.mediaKey = previous.mediaKey
      fresh.awaitingMediaEnd = true
    }
    if (interruptedOwner && (restoredRecoveryOwner || !snapshot.media)) {
      fresh.mediaKey = interruptedOwner.key
      fresh.awaitingMediaEnd = true
      if (!snapshot.media) {
        controller.recovery = Object.assign({}, interruptedRecovery, {
          fallbackMemory: fresh, dueAt: snapshot.now + C.UNREADY_TIMEOUT_MS,
        })
      }
    }
    controller.memory = fresh
    adapter.playOnce(!decide(snapshot, fresh).memory.awaitingMediaEnd)
    controller.start()
  }

  controller.start = function () {
    if (controller.timer || controller.stopped) return
    controller.bar.render(REASON_TEXT.running)
    controller.timer = setInterval(tick, C.TICK_MS)
    tick()
  }

  // ============================================================
  // 调试句柄 —— 测试缝的入口，用例靠它驱动决策核心（见 src/tests/）
  // 刻意只暴露决策核心需要的东西：观察值怎么来、动作怎么执行都归适配层，不在这里开口子
  // ============================================================
  globalThis.__xuexitongAutoNext = {
    VERSION: SCRIPT_VERSION,
    decide: decide,
    initialMemory: initialMemory,
    ACTION: ACTION,
    STOP_REASON: STOP_REASON,
    PENDING: PENDING,
    CONSTANTS: C,
  }

  // ============================================================
  // 启动守卫
  // ============================================================
  function bootstrap() {
    if (!adapter.isStudyPage()) return
    if (globalThis.__afkCoursePolicy?.isExcluded() === true) return
    if (controller.stopped) {
      adapter.pause()
      controller.bar.render(REASON_TEXT[controller.reason] || REASON_TEXT.userStopped, true)
      return
    }
    controller.start()
  }

  if (typeof document !== 'undefined' && typeof location !== 'undefined') {
    if (document.readyState === 'complete' || document.readyState === 'interactive') bootstrap()
    else document.addEventListener('DOMContentLoaded', bootstrap)
  }
})()
