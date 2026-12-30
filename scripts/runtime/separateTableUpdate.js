import { retryAt } from './tableDefaults.js?v=hk6'
import {BASE, DERIVED, EDITOR, SYSTEM, USER} from '../../core/manager.js?v=hk6';
import { executeIncrementalUpdateFromSummary, updateSceneTime } from "./absoluteRefresh.js?v=hk6";
import { newPopupConfirm } from '../../components/popupConfirm.js?v=hk6';
import { reloadCurrentChat } from "/script.js"
import {getTablePrompt,initTableData, undoSheets} from "../../index.js?v=hk6"

let toBeExecuted = [];

/**
 * 初始化两步总结所需的数据
 * @param chat
 * */
function InitChatForTableTwoStepSummary(chat) {
    // 如果currentPiece.uid未定义，则初始化为随机字符串
    if (chat.uid === undefined) {
        chat.uid = SYSTEM.generateRandomString(22);
    }
    // 如果currentPiece.uid_that_references_table_step_update未定义，则初始化为{}
    if (chat.two_step_links === undefined) {
        chat.two_step_links = {};
    }
    // 如果currentPiece.uid_that_references_table_step_update未定义，则初始化为{}
    if (chat.two_step_waiting === undefined) {
        chat.two_step_waiting = {};
    }
}

/**
 * 获取当前滑动对话的唯一标识符
 * @param chat
 * @returns {string}
 */
function getSwipeUid(chat) {
    // 初始化chat
    InitChatForTableTwoStepSummary(chat);
    // 获取当前swipe的唯一标识符
    const swipeUid = `${chat.uid}_${chat.swipe_id}`;
    // 检查当前swipe是否已经存在必要的数据结构
    if (!(swipeUid in chat.two_step_links)) chat.two_step_links[swipeUid] = [];
    if (!(swipeUid in chat.two_step_waiting)) chat.two_step_waiting[swipeUid] = true;
    return swipeUid;
}

/**
 * 检查当前chat是否已经被父级chat执行过
 * @param chat
 * @param targetSwipeUid
 * @returns {*}
 */
function checkIfChatIsExecuted(chat, targetSwipeUid) {
    const chatSwipeUid = getSwipeUid(chat);
    const chatExecutedSwipes = chat.two_step_links[chatSwipeUid];
    return chatExecutedSwipes.includes(targetSwipeUid);
}

/**
 * 处理对话中的标识符
 * @param string
 * @returns {string}
 */
function handleMessages(string) {
    let r = string.replace(/<(tableEdit|think|thinking)>[\s\S]*?<\/\1>/g, '');
    return r;
}

function MarkChatAsWaiting(chat, swipeUid) {
    console.log(USER.getContext().chat);
    console.log('chat.two_step_links:',chat.two_step_links);
    console.log('chat.two_step_waiting:',chat.two_step_waiting);
    chat.two_step_waiting[swipeUid] = true;
}

/**
 * 执行两步总结
 * */
export async function TableTwoStepSummary(mode) {
    if (mode!=="manual" && (USER.tableBaseSetting.isExtensionAble === false || USER.tableBaseSetting.step_by_step === false)) return

    const {piece: todoPiece} = USER.getChatPiece()

    if (!todoPiece) {
        console.log('未找到待填表的对话片段');
        EDITOR.error('未找到待填表的对话片段，请检查当前对话是否正确。');
        return;
    }
    const swipeUid = getSwipeUid(todoPiece);
    let todoChats = todoPiece.mes;

    console.log('待填表的对话片段:', todoChats);

    const popupContentHtml = `<p>累计 ${todoChats.length} 长度的文本，是否开始独立填表？</p>`;

    const popupId = 'stepwiseSummaryConfirm';
    const confirmResult = await newPopupConfirm(
        popupContentHtml,
        "取消",
        "执行填表",
        popupId,
        "不再提示",
        null,          // 不再使用"一直选是"
        "更新时间"     // 新增"更新时间"按钮
    );

    console.log('newPopupConfirm result for stepwise summary:', confirmResult);

    if (confirmResult === false) {
        console.log('用户取消执行独立填表: ', `(${todoChats.length}) `, toBeExecuted);
        MarkChatAsWaiting(todoPiece, swipeUid);
    } else if (confirmResult === 'extra_action') {
        console.log('用户选择仅更新剧情场景: ', `(${todoChats.length}) `);
        EDITOR.info('开始更新剧情场景（时间、地点、角色）...');
        updateSceneTime();
    } else {
        if (confirmResult === 'dont_remind_active') {
            console.log('独立填表弹窗已被禁止，自动执行。');
            EDITOR.info('已选择"不再提示"，操作将在后台自动执行...');
        } else {
            console.log('用户确认执行独立填表');
        }
        manualSummaryChat(todoChats, confirmResult);
    }
}

/**
 * 手动总结聊天（立即填表）
 */
export async function manualSummaryChat(todoChats, confirmResult) {
    const { piece: initialPiece } = USER.getChatPiece();
    if (!initialPiece) {
        EDITOR.error("无法获取当前的聊天片段，操作中止。");
        return;
    }

    if (!retryAt(USER.getContext(), USER.getChatPiece().deep) && initialPiece.hash_sheets && Object.keys(initialPiece.hash_sheets).length > 0) {
        console.log('[Memory Enhancement] 立即填表：检测到表格中有数据，执行恢复操作...');
        try {
            await undoSheets(0);
            EDITOR.success('表格已恢复到上一版本。');
            console.log('[Memory Enhancement] 表格恢复成功，准备执行填表。');
        } catch (e) {
            EDITOR.error('恢复表格失败，操作中止。', e.message, e);
            console.error('[Memory Enhancement] 调用 undoSheets 失败:', e);
            return;
        }
    } else {
        console.log('[Memory Enhancement] 立即填表：已保存重生成起点或表格为空，跳过恢复步骤，直接执行填表。');
    }

    const { piece: referencePiece } = USER.getChatPiece();
    if (!referencePiece) {
        EDITOR.error("无法获取用于操作的聊天片段，操作中止。");
        return;
    }

    const originText = getTablePrompt(referencePiece);
    const finalPrompt = initTableData();
    const useMainApiForStepByStep = USER.tableBaseSetting.step_by_step_use_main_api ?? true;
    const isSilentMode = confirmResult === 'dont_remind_active';

    const r = await executeIncrementalUpdateFromSummary(
        todoChats,
        originText,
        finalPrompt,
        referencePiece,
        useMainApiForStepByStep,
        USER.tableBaseSetting.bool_silent_refresh,
        isSilentMode
    );

    console.log('执行独立填表（增量更新）结果:', r);
    if (r === 'success') {
        const referenceSwipeUid = getSwipeUid(referencePiece);
        toBeExecuted.forEach(chat => {
            const chatSwipeUid = getSwipeUid(chat);
            chat.two_step_links[chatSwipeUid].push(referenceSwipeUid);
        });
        toBeExecuted = [];

        await USER.saveChat();
        reloadCurrentChat();
        return true;
    } else if (r === 'suspended' || r === 'error' || !r) {
        console.log('执行增量独立填表失败或取消: ', `(${todoChats.length}) `, toBeExecuted);
        return false;
    }
}
