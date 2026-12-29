import { protectedCount } from './tableDefaults.js?v=hk5';
// absoluteRefresh.js
import { BASE, DERIVED, EDITOR, SYSTEM, USER } from '../../core/manager.js?v=hk5';
import { convertOldTablesToNewSheets } from "../../index.js?v=hk5";
import { executeTableEditActions, getTableEditTag } from "../runtime/tableEditParser.js?v=hk5";
import JSON5 from '../../utils/json5.min.mjs?v=hk5'
import { updateSystemMessageTableStatus } from "../renderer/tablePushToChat.js?v=hk5";
import { TableTwoStepSummary } from "./separateTableUpdate.js?v=hk5";
import { estimateTokenCount, handleCustomAPIRequest, handleMainAPIRequest } from "../settings/standaloneAPI.js?v=hk5";
import { profile_prompts } from "../../data/profile_prompts.js?v=hk5";
import { Form } from '../../components/formManager.js?v=hk5';
import { refreshRebuildTemplate } from "../settings/userExtensionSetting.js?v=hk5"
import { safeParse } from '../../utils/stringUtil.js?v=hk5';

// 在解析响应后添加验证
function validateActions(actions) {
    if (!Array.isArray(actions)) {
        console.error('操作列表必须是数组');
        return false;
    }
    return actions.every(action => {
        if (!action.action || !['insert', 'update', 'delete'].includes(action.action.toLowerCase())) {
            console.error(`无效的操作类型: ${action.action}`);
            return false;
        }
        if (typeof action.tableIndex !== 'number') {
            console.error(`tableIndex 必须是数字: ${action.tableIndex}`);
            return false;
        }
        if (action.action !== 'insert' && typeof action.rowIndex !== 'number') {
            console.error(`rowIndex 必须是数字: ${action.rowIndex}`);
            return false;
        }
        if (action.data && typeof action.data === 'object') {
            const invalidKeys = Object.keys(action.data).filter(k => !/^\d+$/.test(k));
            if (invalidKeys.length > 0) {
                console.error(`发现非数字键: ${invalidKeys.join(', ')}`);
                return false;
            }
        }
        return true;
    });
}

function confirmTheOperationPerformed(content) {
    console.log('content:', content);
    return `
<div class="wide100p padding5 dataBankAttachments">
    <div class="refresh-title-bar">
        <h2 class="refresh-title"> 请确认以下操作 </h2>
        <div>

        </div>
    </div>
    <div id="tableRefresh" class="refresh-scroll-content">
        <div>
            <div class="operation-list-container"> ${content.map(table => {
        return `
<h3 class="operation-list-title">${table.tableName}</h3>
<div class="operation-list">
    <table class="tableDom sheet-table">
        <thead>
            <tr>
                ${table.columns.map(column => `<th>${column}</th>`).join('')}
            </tr>
        </thead>
        <tbody>
            ${table.content.map(row => `
            <tr>
                ${row.map(cell => `<td>${cell}</td>`).join('')}
            </tr>
            `).join('')}
        </tbody>
    </table>
</div>
<hr>
`;
    }).join('')}
            </div>
        </div>
    </div>
</div>

<style>
    .operation-list-title {
        text-align: left;
        margin-top: 10px;
    }
    .operation-list-container {
        display: flex;
        flex-wrap: wrap;
    }
    .operation-list {
        width: 100%;
        max-width: 100%;
        overflow: auto;
    }
</style>
`;
}

export function initRefreshTypeSelector() {
    const $selector = $('#table_refresh_type_selector');
    if (!$selector.length) return;
    $selector.empty();
    Object.entries(profile_prompts).forEach(([key, value]) => {
        const option = $('<option></option>')
            .attr('value', key)
            .text((() => {
                switch (value.type) {
                    case 'refresh':
                        return '**旧** ' + (value.name || key);
                    case 'third_party':
                        return '**第三方作者** ' + (value.name || key);
                    default:
                        return value.name || key;
                }
            })());
        $selector.append(option);
    });
    if ($selector.children().length === 0) {
        $selector.append($('<option></option>').attr('value', 'rebuild_base').text('~~~看到这个选项说明出问题了~~~~'));
    }
    console.log('表格刷新类型选择器已更新');
}

export async function getPromptAndRebuildTable(templateName = '', additionalPrompt, force, isSilentUpdate = USER.tableBaseSetting.bool_silent_refresh, chatToBeUsed = '') {
    let r = '';
    try {
        r = await rebuildTableActions(force || true, isSilentUpdate, chatToBeUsed);
        return r;
    } catch (error) {
        console.error('总结失败:', error);
        EDITOR.error(`总结失败: ${error.message}`);
    }
}

function blockDefaultRebuild() {
    if (!protectedCount(USER.getContext().chatMetadata?.hkTableDefaults)) return false
    EDITOR.info('已有默认行，无法整表重建。请使用独立填表追加或更新未保护行。')
    return true
}

export async function rebuildTableActions(force = false, silentUpdate = USER.tableBaseSetting.bool_silent_refresh, chatToBeUsed = '') {
    let r = '';
    if (blockDefaultRebuild()) return 'cancel'
    if (!SYSTEM.lazy('rebuildTableActions', 1000)) return;
    console.log('开始重新生成完整表格');
    const isUseMainAPI = $('#use_main_api').prop('checked');
    try {
        const { piece } = BASE.getLastSheetsPiece();
        if (!piece) {
            throw new Error('findLastestTableData 未返回有效的表格数据');
        }
        const latestTables = BASE.hashSheetsToSheets(piece.hash_sheets).filter(sheet => sheet.enable);
        DERIVED.any.waitingTable = latestTables;
        DERIVED.any.waitingTableIdMap = latestTables.map(table => table.uid);
        const tableJson = latestTables.map((table, index) => ({...table.getReadableJson(), tableIndex: index}));
        const tableJsonText = JSON.stringify(tableJson);
        const tableHeaders = latestTables.map(table => {
            return { tableId: table.uid, headers: table.getHeader() };
        });
        const tableHeadersText = JSON.stringify(tableHeaders);
        console.log('表头数据 (JSON):', tableHeadersText);
        console.log('重整理 - 最新的表格数据:', tableJsonText);
        const chat = USER.getContext().chat;
        const lastChats = chatToBeUsed === '' ? await getRecentChatHistory(chat,
            USER.tableBaseSetting.clear_up_stairs,
            USER.tableBaseSetting.ignore_user_sent,
            USER.tableBaseSetting.rebuild_token_limit_value
        ) : chatToBeUsed;
        const select = USER.tableBaseSetting.lastSelectedTemplate ?? "rebuild_base"
        const template = select === "rebuild_base" ? {
            name: "rebuild_base",
            system_prompt: USER.tableBaseSetting.rebuild_default_system_message_template,
            user_prompt_begin: USER.tableBaseSetting.rebuild_default_message_template,
        } : USER.tableBaseSetting.rebuild_message_template_list[select]
        if (!template) {
            console.error('未找到对应的提示模板，请检查配置', select, template);
            EDITOR.error('未找到对应的提示模板，请检查配置');
            return;
        }
        let systemPrompt = template.system_prompt
        let userPrompt = template.user_prompt_begin;
        let parsedSystemPrompt
        try {
            parsedSystemPrompt = JSON5.parse(systemPrompt)
            console.log('解析后的 systemPrompt:', parsedSystemPrompt);
        } catch (error) {
            console.log("未解析成功", error)
            parsedSystemPrompt = systemPrompt
        }
        const replacePrompt = (input) => {
            let output = input
            output = output.replace(/\$0/g, tableJsonText);
            output = output.replace(/\$1/g, lastChats);
            output = output.replace(/\$2/g, tableHeadersText);
            output = output.replace(/\$3/g, DERIVED.any.additionalPrompt ?? '');
            return output
        }
        if (typeof parsedSystemPrompt === 'string') {
            parsedSystemPrompt = replacePrompt(parsedSystemPrompt);
        } else {
            parsedSystemPrompt = parsedSystemPrompt.map(mes => ({ ...mes, content: replacePrompt(mes.content) }))
        }
        userPrompt = userPrompt.replace(/\$0/g, tableJsonText);
        userPrompt = userPrompt.replace(/\$1/g, lastChats);
        userPrompt = userPrompt.replace(/\$2/g, tableHeadersText);
        userPrompt = userPrompt.replace(/\$3/g, DERIVED.any.additionalPrompt ?? '');
        console.log('systemPrompt:', parsedSystemPrompt);
        let rawContent;
        if (isUseMainAPI) {
            try {
                rawContent = await handleMainAPIRequest(parsedSystemPrompt, userPrompt);
                if (rawContent === 'suspended') {
                    EDITOR.info('操作已取消');
                    return
                }
            } catch (error) {
                EDITOR.clear();
                EDITOR.error('主API请求错误: ' , error.message, error);
                console.error('主API请求错误:', error);
            }
        }
        else {
            try {
                rawContent = await handleCustomAPIRequest(parsedSystemPrompt, userPrompt);
                if (rawContent === 'suspended') {
                    EDITOR.clear();
                    EDITOR.info('操作已取消');
                    return
                }
            } catch (error) {
                EDITOR.clear();
                EDITOR.error('自定义API请求错误: ' , error.message, error);
            }
        }
        console.log('rawContent:', rawContent);
        if (typeof rawContent !== 'string') {
            EDITOR.clear();
            EDITOR.error('API响应内容无效，无法继续处理表格。');
            console.error('API响应内容无效，rawContent:', rawContent);
            return;
        }
        if (!rawContent.trim()) {
            EDITOR.clear();
            EDITOR.error('API响应内容为空，空回复一般是破限问题');
            console.error('API响应内容为空，rawContent:', rawContent);
            return;
        }
        const temp = USER.tableBaseSetting.rebuild_message_template_list[USER.tableBaseSetting.lastSelectedTemplate];
        if (temp && temp.parseType === 'text') {
            showTextPreview(rawContent);
        }
        console.log('响应内容如下：', rawContent);
        let cleanContentTable = null;
        try{
            const parsed = safeParse(rawContent);
            cleanContentTable = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed;
        }catch (error) {
            console.error('解析响应内容失败:', error);
            EDITOR.clear();
            EDITOR.error('解析响应内容失败，请检查API返回的内容是否符合预期格式。', error.message, error);
            showErrorTextPreview(rawContent);
            return;
        }
        console.log('cleanContent:', cleanContentTable);
        if (cleanContentTable) {
            try {
                if (!Array.isArray(cleanContentTable)) {
                    throw new Error("生成的新表格数据不是数组");
                }
                if (!silentUpdate) {
                    const confirmContent = confirmTheOperationPerformed(cleanContentTable);
                    const tableRefreshPopup = new EDITOR.Popup(confirmContent, EDITOR.POPUP_TYPE.TEXT, '', { okButton: "继续", cancelButton: "取消" });
                    EDITOR.clear();
                    await tableRefreshPopup.show();
                    if (!tableRefreshPopup.result) {
                        EDITOR.info('操作已取消');
                        return;
                    }
                }
                if (blockDefaultRebuild()) return 'cancel'
                const { piece } = USER.getChatPiece()
                if (piece) {
                    for (const index in cleanContentTable) {
                        let sheet;
                        const table = cleanContentTable[index];
                        if (table.tableUid){
                            sheet = BASE.getChatSheet(table.tableUid)
                        }else if(table.tableIndex !== undefined) {
                            const uid = DERIVED.any.waitingTableIdMap[table.tableIndex]
                            sheet = BASE.getChatSheet(uid)
                        }else{
                            const uid = DERIVED.any.waitingTableIdMap[index]
                            sheet = BASE.getChatSheet(uid)
                        }
                        if(!sheet) {
                            console.error(`无法找到表格 ${table.tableName} 对应的sheet`);
                            continue;
                        }
                        const valueSheet = [table.columns, ...table.content].map(row => ['', ...row])
                        sheet.rebuildHashSheetByValueSheet(valueSheet);
                        sheet.save(piece, true)
                    }
                    await USER.getContext().saveChat();
                } else {
                    throw new Error("聊天记录为空，请至少有一条聊天记录后再总结");
                }
                BASE.refreshContextView();
                updateSystemMessageTableStatus();
                EDITOR.success('生成表格成功！');
            } catch (error) {
                console.error('保存表格时出错:', error);
                EDITOR.error(`生成表格失败`, error.message, error);
            }
        } else {
            EDITOR.error("生成表格保存失败：内容为空");
            true
        }
    } catch (e) {
        console.error('Error in rebuildTableActions:', e);
        return;
    } finally {
    }
}

async function showTextPreview(text) {
    const previewHtml = `
        <div>
            <span style="margin-right: 10px;">返回的总结结果，请复制后使用</span>
        </div>
        <textarea rows="10" style="width: 100%">${text}</textarea>
    `;
    const popup = new EDITOR.Popup(previewHtml, EDITOR.POPUP_TYPE.TEXT, '', { wide: true });
    await popup.show();
}

async function showErrorTextPreview(text) {
    const previewHtml = `
        <div>
            <span style="margin-right: 10px;">这是AI返回的信息，无法被脚本解析而停止</span>
        </div>
        <textarea rows="10" style="width: 100%">${text}</textarea>
    `;
    const popup = new EDITOR.Popup(previewHtml, EDITOR.POPUP_TYPE.TEXT, '', { wide: true });
    await popup.show();
}

export async function rebuildSheets() {
    const container = document.createElement('div');
    console.log('测试开始');
    const style = document.createElement('style');
    style.innerHTML = `
        .rebuild-preview-item {
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        .rebuild-preview-text {
            display: flex;
            justify-content: left
        }
    `;
    container.appendChild(style);
    const h3Element = document.createElement('h3');
    h3Element.textContent = '重建表格数据';
    container.appendChild(h3Element);
    const previewDiv1 = document.createElement('div');
    previewDiv1.className = 'rebuild-preview-item';
    previewDiv1.innerHTML = `<span>执行完毕后确认？：</span>${USER.tableBaseSetting.bool_silent_refresh ? '否' : '是'}`;
    container.appendChild(previewDiv1);
    const previewDiv2 = document.createElement('div');
    previewDiv2.className = 'rebuild-preview-item';
    previewDiv2.innerHTML = `<span>API：</span>${USER.tableBaseSetting.use_main_api ? '使用主API' : '使用备用API'}`;
    container.appendChild(previewDiv2);
    const hr = document.createElement('hr');
    container.appendChild(hr);
    const selectorContainer = document.createElement('div');
    container.appendChild(selectorContainer);
    const selectorContent = document.createElement('div');
    selectorContent.innerHTML = `
        <span class="rebuild-preview-text" style="margin-top: 10px">提示模板：</span>
        <select id="rebuild_template_selector" class="rebuild-preview-text text_pole" style="width: 100%">
            <option value="">加载中...</option>
        </select>
        <span class="rebuild-preview-text" style="margin-top: 10px">模板信息：</span>
        <div id="rebuild_template_info" class="rebuild-preview-text" style="margin-top: 10px"></div>
        <span class="rebuild-preview-text" style="margin-top: 10px">其他要求：</span>
        <textarea id="rebuild_additional_prompt" class="rebuild-preview-text text_pole" style="width: 100%; height: 80px;"></textarea>
    `;
    selectorContainer.appendChild(selectorContent);
    const $selector = $(selectorContent.querySelector('#rebuild_template_selector'))
    const $templateInfo = $(selectorContent.querySelector('#rebuild_template_info'))
    const $additionalPrompt = $(selectorContent.querySelector('#rebuild_additional_prompt'))
    $selector.empty();
    const temps = USER.tableBaseSetting.rebuild_message_template_list
    Object.entries(temps).forEach(([key, prompt]) => {
        $selector.append(
            $('<option></option>')
                .val(key)
                .text(prompt.name || key)
        );
    });
    const defaultTemplate = USER.tableBaseSetting?.lastSelectedTemplate || 'rebuild_base';
    $selector.val(defaultTemplate);
    if (defaultTemplate === 'rebuild_base') {
        $templateInfo.text("默认模板，适用于Gemini，Grok，DeepSeek，使用聊天记录和表格信息重建表格，应用于初次填表、表格优化等场景。破限来源于TT老师。");
    } else {
        const templateInfo = temps[defaultTemplate]?.info || '无模板信息';
        $templateInfo.text(templateInfo);
    }
    $selector.on('change', function () {
        const selectedTemplate = $(this).val();
        const template = temps[selectedTemplate];
        $templateInfo.text(template.info || '无模板信息');
    })
    const confirmation = new EDITOR.Popup(container, EDITOR.POPUP_TYPE.CONFIRM, '', {
        okButton: "继续",
        cancelButton: "取消"
    });
    await confirmation.show();
    if (confirmation.result) {
        const selectedTemplate = $selector.val();
        const additionalPrompt = $additionalPrompt.val();
        USER.tableBaseSetting.lastSelectedTemplate = selectedTemplate;
        DERIVED.any.additionalPrompt = additionalPrompt;
        getPromptAndRebuildTable();
    }
}

function tableDataToTables(tablesData) {
    return tablesData.map(item => {
        const columns = Array.isArray(item.columns)
            ? item.columns.map(col => String(col))
            : inferColumnsFromContent(item.content);
        return {
            tableName: item.tableName || '未命名表格',
            columns,
            content: item.content || [],
            insertedRows: item.insertedRows || [],
            updatedRows: item.updatedRows || []
        }
    });
}

function inferColumnsFromContent(content) {
    if (!content || content.length === 0) return [];
    const firstRow = content[0];
    return firstRow.map((_, index) => `列${index + 1}`);
}

async function getRecentChatHistory(chat, chatStairs, ignoreUserSent = false, tokenLimit = 0) {
    let filteredChat = chat;
    if (ignoreUserSent && chat.length > 0) {
        filteredChat = chat.filter(c => c.is_user === false);
    }
    if (filteredChat.length < chatStairs && tokenLimit === 0) {
        EDITOR.success(`当前有效记录${filteredChat.length}条，小于设置的${chatStairs}条`);
    }
    const collected = [];
    let totalTokens = 0;
    for (let i = filteredChat.length - 1; i >= 0; i--) {
        const currentStr = `${filteredChat[i].name}: ${filteredChat[i].mes}`
            .replace(/<tableEdit>[\s\S]*?<\/tableEdit>/g, '');
        const tokens = await estimateTokenCount(currentStr);
        if (i === filteredChat.length - 1 && tokenLimit !== 0 && tokens > tokenLimit) {
            totalTokens = tokens;
            EDITOR.success(`最近的聊天记录Token数为${tokens}，超过设置的${tokenLimit}限制，将直接使用该聊天记录`);
            console.log(`最近的聊天记录Token数为${tokens}，超过设置的${tokenLimit}限制，将直接使用该聊天记录`);
            collected.push(currentStr);
            break;
        }
        if (tokenLimit !== 0 && (totalTokens + tokens) > tokenLimit) {
            EDITOR.success(`本次发送的聊天记录Token数约为${totalTokens}，共计${collected.length}条`);
            console.log(`本次发送的聊天记录Token数约为${totalTokens}，共计${collected.length}条`);
            break;
        }
        totalTokens += tokens;
        collected.push(currentStr);
        if (tokenLimit === 0 && collected.length >= chatStairs) {
            break;
        }
    }
    const chatHistory = collected.reverse().join('\n');
    return chatHistory;
}

function fixTableFormat(inputText) {
    try {
        return safeParse(inputText);
    } catch (error) {
        console.error("修复失败:", error);
        const popup = new EDITOR.Popup(`脚本无法解析返回的数据，可能是破限力度问题，也可能是输出掉格式。这里是返回的数据：<div>${inputText}</div>`, EDITOR.POPUP_TYPE.CONFIRM, '', { okButton: "确定" });
        popup.show();
        throw new Error('无法解析表格数据');
    }
}
window.fixTableFormat = fixTableFormat;

export async function modifyRebuildTemplate() {
    const selectedTemplate = USER.tableBaseSetting.lastSelectedTemplate;
    const sheetConfig = {
        formTitle: "编辑表格总结模板",
        formDescription: "设置总结时的提示词结构，$0为当前表格数据，$1为上下文聊天记录，$2为表格模板[表头]数据，$3为用户输入的附加提示",
        fields: [
            { label: '模板名字：', type: 'label', text: selectedTemplate },
            { label: '系统提示词', type: 'textarea', rows: 6, dataKey: 'system_prompt', description: '(填写破限，或者直接填写提示词整体json结构，填写结构的话，整理规则将被架空)' },
            { label: '总结规则', type: 'textarea', rows: 6, dataKey: 'user_prompt_begin', description: '(用于给AI说明怎么重新整理）' },
        ],
    }
    let initialData = null
    if (selectedTemplate === 'rebuild_base')
        return EDITOR.warning('默认模板不能修改，请新建模板');
    else
        initialData = USER.tableBaseSetting.rebuild_message_template_list[selectedTemplate]
    const formInstance = new Form(sheetConfig, initialData);
    const popup = new EDITOR.Popup(formInstance.renderForm(), EDITOR.POPUP_TYPE.CONFIRM, '', { okButton: "保存", allowVerticalScrolling: true, cancelButton: "取消" });
    await popup.show();
    if (popup.result) {
        const result = formInstance.result();
        USER.tableBaseSetting.rebuild_message_template_list = {
            ...USER.tableBaseSetting.rebuild_message_template_list,
            [selectedTemplate]: {
                ...result,
                name: selectedTemplate,
            }
        }
        EDITOR.success(`修改模板 "${selectedTemplate}" 成功`);
    }
}

export async function newRebuildTemplate() {
    const sheetConfig = {
        formTitle: "新建表格总结模板",
        formDescription: "设置表格总结时的提示词结构，$0为当前表格数据，$1为上下文聊天记录，$2为表格模板[表头]数据，$3为用户输入的附加提示",
        fields: [
            { label: '模板名字', type: 'text', dataKey: 'name' },
            { label: '系统提示词', type: 'textarea', rows: 6, dataKey: 'system_prompt', description: '(填写破限，或者直接填写提示词整体json结构，填写结构的话，整理规则将被架空)' },
            { label: '整理规则', type: 'textarea', rows: 6, dataKey: 'user_prompt_begin', description: '(用于给AI说明怎么重新整理）' },
        ],
    }
    const initialData = {
        name: "新表格总结模板",
        system_prompt: USER.tableBaseSetting.rebuild_default_system_message_template,
        user_prompt_begin: USER.tableBaseSetting.rebuild_default_message_template,
    };
    const formInstance = new Form(sheetConfig, initialData);
    const popup = new EDITOR.Popup(formInstance.renderForm(), EDITOR.POPUP_TYPE.CONFIRM, '', { okButton: "保存", allowVerticalScrolling: true, cancelButton: "取消" });
    await popup.show();
    if (popup.result) {
        const result = formInstance.result();
        const name = createUniqueName(result.name)
        result.name = name;
        USER.tableBaseSetting.rebuild_message_template_list = {
            ...USER.tableBaseSetting.rebuild_message_template_list,
            [name]: result
        }
        USER.tableBaseSetting.lastSelectedTemplate = name;
        refreshRebuildTemplate()
        EDITOR.success(`新建模板 "${name}" 成功`);
    }
}

function createUniqueName(baseName) {
    let name = baseName;
    let counter = 1;
    while (USER.tableBaseSetting.rebuild_message_template_list[name]) {
        name = `${baseName} (${counter})`;
        counter++;
    }
    return name;
}

export async function deleteRebuildTemplate() {
    const selectedTemplate = USER.tableBaseSetting.lastSelectedTemplate;
    if (selectedTemplate === 'rebuild_base') {
        return EDITOR.warning('默认模板不能删除');
    }
    const confirmation = await EDITOR.callGenericPopup('是否删除此模板？', EDITOR.POPUP_TYPE.CONFIRM, '', { okButton: "继续", cancelButton: "取消" });
    if (confirmation) {
        const newTemplates = {};
        Object.values(USER.tableBaseSetting.rebuild_message_template_list).forEach((template) => {
            if (template.name !== selectedTemplate) {
                newTemplates[template.name] = template;
            }
        });
        USER.tableBaseSetting.rebuild_message_template_list = newTemplates;
        USER.tableBaseSetting.lastSelectedTemplate = 'rebuild_base';
        refreshRebuildTemplate();
        EDITOR.success(`删除模板 "${selectedTemplate}" 成功`);
    }
}

export async function exportRebuildTemplate() {
    const selectedTemplate = USER.tableBaseSetting.lastSelectedTemplate;
    if (selectedTemplate === 'rebuild_base') {
        return EDITOR.warning('默认模板不能导出');
    }
    const template = USER.tableBaseSetting.rebuild_message_template_list[selectedTemplate];
    if (!template) {
        return EDITOR.error(`未找到模板 "${selectedTemplate}"`);
    }
    const blob = new Blob([JSON.stringify(template, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${selectedTemplate}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    EDITOR.success(`导出模板 "${selectedTemplate}" 成功`);
}

export async function importRebuildTemplate() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', async (event) => {
        const file = event.target.files[0];
        if (!file) {
            EDITOR.error('未选择文件');
            return;
        }
        try {
            const text = await file.text();
            const template = JSON.parse(text);
            if (!template.name || !template.system_prompt || !template.user_prompt_begin) {
                throw new Error('无效的模板格式');
            }
            const name = createUniqueName(template.name);
            template.name = name;
            USER.tableBaseSetting.rebuild_message_template_list = {
                ...USER.tableBaseSetting.rebuild_message_template_list,
                [name]: template
            };
            USER.tableBaseSetting.lastSelectedTemplate = name;
            refreshRebuildTemplate();
            EDITOR.success(`导入模板 "${name}" 成功`);
        } catch (error) {
            EDITOR.error(`导入失败`, error.message, error);
        } finally {
            document.body.removeChild(input);
        }
    });
    input.click();
}

export async function triggerStepByStepNow() {
    console.log('[Memory Enhancement] Manually triggering step-by-step update...');
    TableTwoStepSummary("manual")
}

export async function executeIncrementalUpdateFromSummary(
    chatToBeUsed = '',
    originTableText,
    finalPrompt,
    referencePiece,
    useMainAPI,
    silentUpdate = USER.tableBaseSetting.bool_silent_refresh,
    isSilentMode = false
) {
    if (!SYSTEM.lazy('executeIncrementalUpdate', 1000)) return '';
    try {
        DERIVED.any.waitingPiece = referencePiece;
        const separateReadContextLayers = Number($('#separateReadContextLayers').val());
        const contextChats = await getRecentChatHistory(USER.getContext().chat, separateReadContextLayers, true);
        const summaryChats = chatToBeUsed;
        let lorebookContent = '';
        if (USER.tableBaseSetting.separateReadLorebook && window.TavernHelper) {
            try {
                const charLorebooks = await window.TavernHelper.getCharLorebooks({ type: 'all' });
                const bookNames = [];
                if (charLorebooks.primary) {
                    bookNames.push(charLorebooks.primary);
                }
                if (charLorebooks.additional && charLorebooks.additional.length > 0) {
                    bookNames.push(...charLorebooks.additional);
                }
                for (const bookName of bookNames) {
                    if (bookName) {
                        const entries = await window.TavernHelper.getLorebookEntries(bookName);
                        if (entries && entries.length > 0) {
                            lorebookContent += entries.map(entry => entry.content).join('\n');
                        }
                    }
                }
            } catch (e) {
                console.error('[Memory Enhancement] Error fetching lorebook content:', e);
            }
        }
        let systemPromptForApi;
        let userPromptForApi;
        console.log("[Memory Enhancement] Step-by-step summary: Parsing and using multi-message template string.");
        const stepByStepPromptString = USER.tableBaseSetting.step_by_step_user_prompt;
        let promptMessages;
        try {
            promptMessages = JSON5.parse(stepByStepPromptString);
            if (!Array.isArray(promptMessages) || promptMessages.length === 0) {
                throw new Error("Parsed prompt is not a valid non-empty array.");
            }
        } catch (e) {
            console.error("Error parsing step_by_step_user_prompt string:", e, "Raw string:", stepByStepPromptString);
            EDITOR.error("独立填表提示词格式错误，无法解析。请检查插件设置。", e.message, e);
            return 'error';
        }
        const replacePlaceholders = (text) => {
            if (typeof text !== 'string') return '';
            text = text.replace(/(?<!\\)\$0/g, () => originTableText);
            text = text.replace(/(?<!\\)\$1/g, () => contextChats);
            text = text.replace(/(?<!\\)\$2/g, () => summaryChats);
            text = text.replace(/(?<!\\)\$3/g, () => finalPrompt);
            text = text.replace(/(?<!\\)\$4/g, () => lorebookContent);
            return text;
        };
        const processedMessages = promptMessages.map(msg => ({
            ...msg,
            content: replacePlaceholders(msg.content)
        }));
        systemPromptForApi = processedMessages;
        userPromptForApi = null;
        console.log("Step-by-step: Prompts constructed from parsed multi-message template and sent as an array.");
        if (Array.isArray(systemPromptForApi)) {
            console.log('API-bound data (as message array):', systemPromptForApi);
            const totalContent = systemPromptForApi.map(m => m.content).join('');
            console.log('Estimated token count:', estimateTokenCount(totalContent));
        } else {
            console.log('System Prompt for API:', systemPromptForApi);
            console.log('User Prompt for API:', userPromptForApi);
            console.log('Estimated token count:', estimateTokenCount(systemPromptForApi + (userPromptForApi || '')));
        }
        let rawContent;
        if (useMainAPI) {
            try {
                rawContent = await handleMainAPIRequest(
                    systemPromptForApi,
                    null,
                    isSilentMode
                );
                if (rawContent === 'suspended') {
                    EDITOR.info('操作已取消 (主API)');
                    return 'suspended';
                }
            } catch (error) {
                console.error('主API请求错误:', error);
                EDITOR.error('主API请求错误: ' , error.message, error);
                return 'error';
            }
        } else {
            try {
                rawContent = await handleCustomAPIRequest(systemPromptForApi, userPromptForApi, true, isSilentMode);
                if (rawContent === 'suspended') {
                    EDITOR.info('操作已取消 (自定义API)');
                    return 'suspended';
                }
            } catch (error) {
                EDITOR.error('自定义API请求错误: ' , error.message, error);
                return 'error';
            }
        }
        if (typeof rawContent !== 'string' || !rawContent.trim()) {
            EDITOR.error('API响应内容无效或为空。');
            return 'error';
        }
        const { matches } = getTableEditTag(rawContent);
        if (!matches || matches.length === 0) {
            EDITOR.info("AI未返回任何有效的<tableEdit>操作指令，表格内容未发生变化。");
            return 'success';
        }
        try {
            if (!executeTableEditActions(matches, referencePiece)) return 'success'
        } catch (e) {
            EDITOR.error("执行表格操作指令时出错: ", e.message, e);
            console.error("错误原文: ", matches.join('\n'));
        }
        USER.saveChat()
        BASE.refreshContextView();
        updateSystemMessageTableStatus();
        EDITOR.success('独立填表完成！');
        return 'success';
    } catch (error) {
        console.error('执行增量更新时出错:', error);
        EDITOR.error(`执行增量更新失败`, error.message, error);
        console.log('[Memory Enhancement Plugin] Error context:', {
            timestamp: new Date().toISOString(),
            error: error.message,
            stack: error.stack,
        });
        return 'error';
    }
}

/**
 * 只更新剧情场景（时间、地点、角色），不进行表格总结
 * 适用于过渡剧情场景，需要更新剧情推进但不需要重新总结表格内容
 */
export async function updateSceneTime() {
    try {
        const { piece: lastestPiece } = BASE.getLastSheetsPiece();
        if (!lastestPiece || !lastestPiece.hash_sheets) {
            EDITOR.error("没有表格数据，无法更新场景");
            return;
        }

        const sheets = BASE.hashSheetsToSheets(BASE.activeHashes(lastestPiece));
        const enabledSheets = sheets.filter(sheet => sheet.enable && sheet.sendToContext !== false);

        if (enabledSheets.length === 0) {
            EDITOR.error("没有启用的表格，无法更新场景");
            return;
        }

        const foundSpacetimeIndex = enabledSheets.findIndex(s => s.name === '时空表格' || s.name.includes('时空'));
        const spacetimeIndex = foundSpacetimeIndex !== -1 ? foundSpacetimeIndex : 0;
        const spacetimeSheet = enabledSheets[spacetimeIndex];

        const lockedRows = USER.getContext().chatMetadata?.hkTableDefaults?.sheets[spacetimeSheet.uid]
        if (lockedRows?.slice(1).some(row => row[0] === spacetimeSheet.hashSheet[1]?.[0])) {
            EDITOR.info('场景更新的目标行已保存为默认，请手动修改。')
            return 'cancel'
        }
        const chatStairs = USER.tableBaseSetting?.clear_up_stairs || 20;
        const chatHistory = await getRecentChatHistory(
            USER.getContext().chat,
            chatStairs,
            false,
            USER.tableBaseSetting?.rebuild_token_limit_value || 0
        );

        let currentSpacetimeData = '';
        if (spacetimeSheet) {
            const csv = spacetimeSheet.getSheetCSV();
            const headers = spacetimeSheet.getCellsByRowIndex(0).slice(1)
                .map((cell, idx) => `${idx}:${cell.data.value}`).join(', ');
            currentSpacetimeData = `目标表格索引: ${spacetimeIndex} (${spacetimeSheet.name})\n时空表格列索引: ${headers}\n当前数据:\n${csv}`;
        }

        const actionExample = spacetimeSheet.isEmpty()
            ? `insertRow(${spacetimeIndex}, {1: "21:40", 2: "家"})`
            : `updateRow(${spacetimeIndex}, 0, {1: "21:40", 2: "家"})`;
        const systemContent = `你是剧情场景更新助手。根据聊天记录分析场景变化，仅输出 <tableEdit> 操作。\n\n${currentSpacetimeData}\n\n# 列索引\n0:日期  1:时间  2:地点  3:角色名\n\n# 更新规则（仅更新有变化的列）\n- 日期：剧情跨天时更新，沿用现有格式\n- 时间：剧情明确时间推进时更新（如"傍晚"、"三天后"），沿用现有格式\n- 地点：角色移至新地点时更新，仅填地点名\n- 角色：新角色出场或旧角色离场时更新，仅填角色名，多个用 / 分隔\n- 禁用逗号与双引号，语义分隔用 /\n\n# 输出格式\n<tableEdit>\n<!--\n${actionExample}\n-->\n</tableEdit>\n\n# 约束\n1. 仅输出 <tableEdit> 标签及注释，无变化则输出空标签\n2. 日期/时间格式须与表格现有数据一致\n3. 角色列仅填角色名，严禁动作/场景/对话描写\n4. 仅操作表格索引 ${spacetimeIndex}，禁止操作其他表格\n5. 禁止输出思考过程或解释`;

        const userContent = `根据聊天记录判断场景变化并更新：\n\n${chatHistory}`;
        const orderedPrompts = [
            { role: 'system', content: systemContent },
            { role: 'user', content: userContent }
        ];

        let rawContent;
        try {
            rawContent = USER.tableBaseSetting.step_by_step_use_main_api === false
                ? await handleCustomAPIRequest(orderedPrompts, null, true, true)
                : await handleMainAPIRequest(orderedPrompts, null, true);
            if (rawContent === 'suspended') {
                EDITOR.info('更新场景操作已取消');
                return 'suspended';
            }
        } catch (error) {
            if (USER.tableBaseSetting.step_by_step_use_main_api === false) {
                EDITOR.error('更新场景API请求错误: ', error.message, error);
                return 'error';
            }
            try {
                rawContent = await handleCustomAPIRequest(orderedPrompts, null, true, true);
                if (rawContent === 'suspended') {
                    EDITOR.info('更新场景操作已取消 (自定义API)');
                    return 'suspended';
                }
            } catch (error2) {
                EDITOR.error('更新场景API请求错误: ', error2.message, error2);
                return 'error';
            }
        }

        if (typeof rawContent !== 'string' || !rawContent.trim()) {
            EDITOR.error('API响应内容无效或为空。');
            return 'error';
        }

        const { matches } = getTableEditTag(rawContent);

        if (!matches || matches.length === 0) {
            EDITOR.info("AI未检测到需要更新的剧情场景，表格保持不变。");
            return 'success';
        }

        try {
            if (!executeTableEditActions(matches, lastestPiece)) return 'success';
        } catch (e) {
            EDITOR.error("执行场景更新指令时出错: ", e.message, e);
            console.error("错误原文: ", matches.join('\n'));
        }

        USER.saveChat();
        BASE.refreshContextView();
        updateSystemMessageTableStatus();
        EDITOR.success('剧情场景更新完成！');
        return 'success';

    } catch (error) {
        console.error('更新剧情场景时出错:', error);
        EDITOR.error('更新剧情场景失败', error.message, error);
        return 'error';
    }
}
