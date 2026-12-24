<script lang="ts">
  import RandomDocPlugin from "../index"
  import { onMount } from "svelte"
  import RandomDocConfig from "../models/RandomDocConfig"
  import { showMessage } from "siyuan"
  import IncrementalReviewer, { DEFAULT_PRIORITY, MAX_PRIORITY, MIN_PRIORITY } from "../service/IncrementalReviewer"
  import { isLocked } from "../stores/lockStore"

  // props
  export let pluginInstance: RandomDocPlugin
  export let dialog

  let storeConfig: RandomDocConfig
  let reviewMode: any = "incremental"
  let excludeVisited = true
  let autoResetOnStartup = false
  let autoReloadWhenEmpty = false
  let absolutePriorityProb = 0;
  let roamTemperature = 0.55;
  let enableAutoLifecycleEvolution = true;
  let excludeDoneDocs = true;
  let enableDebugLog = false;
  
  // 渐进模式配置相关
  let reviewer: IncrementalReviewer

  // 批量随机重置文档优先级相关变量
  let batchResetCurrentMin = 0;
  let batchResetCurrentMax = 10;
  let batchResetNewMin = 5;
  let batchResetNewMax = 10;
  let isProcessingBatchReset = false;
  let batchResetProgress = 0;
  let batchResetTotal = 0;
  let batchResetCurrent = 0;
  
  // 清空所有文档数据相关变量
  let isProcessingClearData = false;
  let clearDataProgress = 0;
  let clearDataTotal = 0;
  let clearDataCurrent = 0;

  let activeTab = 0;
  const tabList = ["基本配置", "批量优先级重置", "智能推荐设置"];

  // 推荐配置
  let recommendRecentCount = 3
  let recommendTopCount = 2
  let recommendTopK = 8
  let recommendMaxCandidates = 120
  let recommendMaxParagraphs = 8
  let autoAlignRecommendationPriority = false
  const priorityAlignHelpText = `
阻尼软对齐（Damped EMA Alignment）：
依据当前推荐列表的综合相关性，对未锁定文档的优先级施加温和、渐进的正向牵引，避免旧版暴力拉伸把排名靠后的高相关文档砸到低分。
①. 自动跳过用户已锁定的文档。
②. 采用阻尼更新：P_new = 0.75 × P_old + 0.25 × P_target。
③. 单次最大调整幅度封顶 ±0.8，温和提升真正相关的文档。
  `.trim()
  const showPriorityAlignHelp = () => alert(priorityAlignHelpText)

  const onSaveSetting = async () => {
    try {
      storeConfig.reviewMode = reviewMode
      storeConfig.excludeVisited = excludeVisited
      storeConfig.autoResetOnStartup = autoResetOnStartup
      storeConfig.autoReloadWhenEmpty = autoReloadWhenEmpty
      storeConfig.absolutePriorityProb = Math.max(0, Math.min(1, Number(absolutePriorityProb)))
      storeConfig.roamTemperature = Math.max(0.05, Math.min(2.0, Number(roamTemperature) || 0.55))
      storeConfig.enableAutoLifecycleEvolution = enableAutoLifecycleEvolution
      storeConfig.excludeDoneDocs = excludeDoneDocs
      storeConfig.enableDebugLog = enableDebugLog
      storeConfig.recentAnchorCount = Number(recommendRecentCount) || 1
      storeConfig.topAnchorCount = Number(recommendTopCount) || 1
      storeConfig.recommendTopK = Number(recommendTopK) || 3
      storeConfig.recommendMaxCandidates = Number(recommendMaxCandidates) || 50
      storeConfig.recommendMaxParagraphs = Number(recommendMaxParagraphs) || 8
      storeConfig.autoAlignRecommendationPriority = autoAlignRecommendationPriority
      storeConfig = await pluginInstance.saveMainConfig(storeConfig)
      pluginInstance.setDebugLogEnabled(enableDebugLog)

      showMessage(`${pluginInstance.i18n.settingConfigSaveSuccess}`, 2000, "info")
      dialog.destroy()
    } catch (error) {
      showMessage("保存配置失败: " + error.message, 5000, "error")
    }
  }

  // 批量随机重置文档优先级
  async function batchRandomResetPriority() {
    try {
      const currentMin = Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, Number(batchResetCurrentMin)))
      const currentMax = Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, Number(batchResetCurrentMax)))
      const newMin = Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, Number(batchResetNewMin)))
      const newMax = Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, Number(batchResetNewMax)))

      if (!Number.isFinite(currentMin) || !Number.isFinite(currentMax) || !Number.isFinite(newMin) || !Number.isFinite(newMax)) {
        showMessage("请输入有效的优先级范围数值", 3000, "error");
        return;
      }

      // 输入验证
      if (currentMin > currentMax) {
        showMessage("当前优先级下限不能大于上限", 3000, "error");
        return;
      }
      if (newMin > newMax) {
        showMessage("重置后优先级下限不能大于上限", 3000, "error");
        return;
      }
      
      // 设置处理状态
      isProcessingBatchReset = true;
      batchResetProgress = 0;
      batchResetCurrent = 0;
      batchResetTotal = 0;
      
      // 构建过滤条件
      const filterCondition = await reviewer.buildFilterCondition(storeConfig);
      
      // 构建SQL查询，找出所有在指定优先级范围内的文档（未设置优先级的文档按默认值 5.0 视为在包含 5.0 的范围内）
      const includesDefaultPriority = currentMin <= DEFAULT_PRIORITY && currentMax >= DEFAULT_PRIORITY;
      const priorityCondition = includesDefaultPriority
        ? `AND (
            EXISTS (
              SELECT 1 FROM attributes
              WHERE block_id = blocks.id
              AND name = 'custom-priority'
              AND value <> ''
              AND CAST(value AS REAL) >= ${currentMin}
              AND CAST(value AS REAL) <= ${currentMax}
            )
            OR NOT EXISTS (
              SELECT 1 FROM attributes
              WHERE block_id = blocks.id
              AND name = 'custom-priority'
              AND value <> ''
            )
          )`
        : `AND EXISTS (
            SELECT 1 FROM attributes
            WHERE block_id = blocks.id
            AND name = 'custom-priority'
            AND value <> ''
            AND CAST(value AS REAL) >= ${currentMin}
            AND CAST(value AS REAL) <= ${currentMax}
          )`;
      
      // 构建完整的查询语句
      const countSql = `
        SELECT COUNT(id) as total FROM blocks 
        WHERE type = 'd' 
        ${filterCondition}
        ${priorityCondition}
      `;
      
      // 执行查询，统计符合条件的文档数量
      const countResult = await pluginInstance.kernelApi.sql(countSql);
      if (countResult.code !== 0) {
        throw new Error(countResult.msg);
      }
      
      batchResetTotal = countResult.data?.[0]?.total || 0;
      
      // 检查是否有符合条件的文档
      if (batchResetTotal === 0) {
        isProcessingBatchReset = false;
        showMessage("没有找到符合当前优先级范围的文档", 5000, "info");
        return;
      }
      
      // 分页获取所有符合条件的文档
      const pageSize = 500;
      let allDocs = [];
      
      for (let offset = 0; offset < batchResetTotal; offset += pageSize) {
        const pageSql = `
          SELECT id FROM blocks 
          WHERE type = 'd' 
          ${filterCondition}
          ${priorityCondition}
          LIMIT ${pageSize} OFFSET ${offset}
        `;
        
        const pageResult = await pluginInstance.kernelApi.sql(pageSql);
        if (pageResult.code !== 0) {
          throw new Error(pageResult.msg);
        }
        
        const pageDocs = pageResult.data as any[] || [];
        allDocs = allDocs.concat(pageDocs);
        
        batchResetProgress = Math.floor((allDocs.length / batchResetTotal) * 40); // 前40%进度用于收集文档
      }
      
      // 分批随机设置新的文档优先级
      const updateBatchSize = 50;
      for (let i = 0; i < allDocs.length; i += updateBatchSize) {
        const chunk = allDocs.slice(i, i + updateBatchSize);
        const updates = chunk.map((doc) => ({
          docId: doc.id,
          priority: parseFloat((Math.random() * (newMax - newMin) + newMin).toFixed(2)),
        }));

        await reviewer.batchUpdateDocPriorities(updates, updateBatchSize);

        batchResetCurrent = Math.min(allDocs.length, i + chunk.length);
        batchResetProgress = Math.floor(40 + (batchResetCurrent / allDocs.length) * 60);
        showMessage(`正在重置文档优先级: ${batchResetCurrent}/${allDocs.length}`, 800, "info");
      }
      
      // 处理完成
      isProcessingBatchReset = false;
      showMessage(`成功重置 ${allDocs.length} 篇文档的优先级`, 5000, "info");
      
    } catch (error) {
      isProcessingBatchReset = false;
      pluginInstance.logger.error("批量重置文档优先级失败", error);
      showMessage(`批量重置文档优先级失败: ${error.message}`, 5000, "error");
    }
  }

  // 清空所有文档优先级和漫游数据
  async function clearAllDocumentData() {
    try {
      // 显示警告确认对话框
      const warningMessage = `⚠️ 此操作不可逆！

此操作将删除所有文档的以下属性：
• 文档优先级 (custom-priority)
• 文档生命周期与冷却元数据 (custom-roam-state / custom-priority-meta)
• 漫游次数记录 (custom-roaming-count)
• 漫游时间记录 (custom-roaming-last)
• 访问次数记录 (custom-visit-count)

完全卸载本插件前使用这个功能，删除文档优先级、漫游记录和访问记录属性数据。
好的插件，不乱拉屎(≖ᴗ≖๑)

确定要继续吗？`

      const confirmed = window.confirm(warningMessage)

      if (!confirmed) {
        return
      }

      // 设置处理状态
      isProcessingClearData = true
      clearDataProgress = 0
      clearDataCurrent = 0
      clearDataTotal = 0

      // 调用IncrementalReviewer的清空方法
      const clearResult = await reviewer.clearAllDocumentData((current, total) => {
        clearDataCurrent = current
        clearDataTotal = total
        clearDataProgress = Math.floor((current / total) * 100)
      })

      // 处理完成
      isProcessingClearData = false
      
      // 显示完成信息
      showMessage(`已清空 ${clearResult.clearedDocs} 篇文档的优先级和漫游数据`, 5000, "info")
      
      // 自动关闭设置页面
      setTimeout(() => {
        dialog.destroy()
      }, 2000)

    } catch (error) {
      isProcessingClearData = false
      pluginInstance.logger.error("清空所有文档数据失败", error)
      showMessage(`清空数据失败: ${error.message}`, 5000, "error")
    }
  }

  const onCancel = async () => {
    dialog.destroy()
  }
  
  // 初始化审阅器实例
  function initReviewer() {
    reviewer = new IncrementalReviewer(storeConfig, pluginInstance)
  }

  onMount(async () => {
    storeConfig = await pluginInstance.loadMainConfig()
    reviewMode = storeConfig?.reviewMode ?? "incremental"
    excludeVisited = storeConfig?.excludeVisited !== false
    autoResetOnStartup = storeConfig?.autoResetOnStartup ?? false
    autoReloadWhenEmpty = storeConfig?.autoReloadWhenEmpty ?? false
    absolutePriorityProb = typeof storeConfig?.absolutePriorityProb === 'number' ? storeConfig.absolutePriorityProb : 0;
    roamTemperature = typeof storeConfig?.roamTemperature === 'number' ? storeConfig.roamTemperature : 0.55;
    enableAutoLifecycleEvolution = storeConfig?.enableAutoLifecycleEvolution !== false;
    excludeDoneDocs = storeConfig?.excludeDoneDocs !== false;
    enableDebugLog = storeConfig?.enableDebugLog ?? false;
    recommendRecentCount = storeConfig?.recentAnchorCount ?? 3
    recommendTopCount = storeConfig?.topAnchorCount ?? 2
    recommendTopK = storeConfig?.recommendTopK ?? 8
    recommendMaxCandidates = storeConfig?.recommendMaxCandidates ?? 120
    recommendMaxParagraphs = storeConfig?.recommendMaxParagraphs ?? 8
    autoAlignRecommendationPriority = storeConfig?.autoAlignRecommendationPriority ?? false
      
    initReviewer()
  })
</script>

<div class="random-doc-setting">
  <div class="config__tab-header">
    <div class="tab-items">
      {#each tabList as tab, idx}
        <div class="tab-item {activeTab === idx ? 'active' : ''}" on:click={() => activeTab = idx}>{tab}</div>
      {/each}
    </div>
  </div>
  <div class="config__tab-container">
    {#if activeTab === 0}
      <!-- 基本配置页内容 -->
      <div class="fn__block form-item incremental-config-section">
        <div class="config-section">
          <div class="form-row">
            <div class="form-group">
              <div class="label-input-row">
                <h4 class="setting-title">绝对优先级顺序漫游概率</h4>
                <input
                  class="b3-text-field right-align-input"
                  type="number"
                  min="0"
                  max="1"
                  step="0.1"
                  bind:value={absolutePriorityProb}
                  on:input={() => {
                    if (String(absolutePriorityProb) === '' || isNaN(Number(absolutePriorityProb))) absolutePriorityProb = 0;
                    else absolutePriorityProb = Math.max(0, Math.min(1, Number(absolutePriorityProb)));
                  }}
                  disabled={$isLocked}
                  readonly={$isLocked}
                />
              </div>
              <p class="help-text">设置为0则禁用，设置为0.2表示20%的概率直接漫游优先级最高的未访问文档。范围0~1。</p>
            </div>
          </div>
          <div class="form-row">
            <div class="form-group">
              <div class="label-input-row">
                <h4 class="setting-title">Softmax 随机探索度（温度 τ）</h4>
                <input
                  class="b3-text-field right-align-input"
                  type="number"
                  min="0.05"
                  max="2"
                  step="0.05"
                  bind:value={roamTemperature}
                  disabled={$isLocked}
                  readonly={$isLocked}
                />
              </div>
              <p class="help-text">越小越偏向综合分最高的文档（≤0.05 等效严格排序），越大越发散探索。推荐 0.25~1.05。</p>
            </div>
          </div>
          <div class="form-row">
            <div class="form-group">
              <h4 class="setting-title">渐进阅读冷却与饱和策略</h4>
              <label>
                <input
                  type="checkbox"
                  bind:checked={enableAutoLifecycleEvolution}
                  disabled={$isLocked}
                />
                加工期（前3轮深读/编辑）保持优先级并短期冷却；第4轮起或大幅摘空后温和衰减并给出毕业轻提示
              </label>
            </div>
          </div>
          <div class="form-row">
            <div class="form-group">
              <h4 class="setting-title">排除已归档文档</h4>
              <label>
                <input
                  type="checkbox"
                  bind:checked={excludeDoneDocs}
                  disabled={$isLocked}
                />
                勾选后，已标记归档（done）的文档不再参与高频漫游与推荐
              </label>
            </div>
          </div>
          <div class="form-row">
            <div class="form-group">
              <h4 class="setting-title">排除已访问文档</h4>
              <label>
                <input
                  type="checkbox"
                  bind:checked={excludeVisited}
                  disabled={$isLocked}
                />
                勾选后已漫游的文档不会重复出现，不勾选可能再次漫游
              </label>
            </div>
          </div>
          {#if excludeVisited}
          <div class="form-row">
            <div class="form-group">
              <h4 class="setting-title">自动重载漫游</h4>
              <label>
                <input
                  type="checkbox"
                  bind:checked={autoReloadWhenEmpty}
                  disabled={$isLocked}
                />
                开启后，当没有可用文档时自动清除访问记录并重新开始
              </label>
              <p class="help-text">仅在开启"排除已访问文档"时生效</p>
            </div>
          </div>
          <div class="form-row">
            <div class="form-group">
              <h4 class="setting-title">自动重置访问记录</h4>
              <label>
                <input
                  type="checkbox"
                  bind:checked={autoResetOnStartup}
                  disabled={$isLocked}
                />
                开启后，每次启动自动清空已访问文档记录
              </label>
            </div>
          </div>
          {/if}
          <div class="form-row">
            <div class="form-group">
              <h4 class="setting-title">{pluginInstance.i18n.enableDebugLog}</h4>
              <label>
                <input
                  type="checkbox"
                  bind:checked={enableDebugLog}
                  disabled={$isLocked}
                />
                {pluginInstance.i18n.enableDebugLogTip}
              </label>
            </div>
          </div>
        </div>
      </div>
    {/if}
    {#if activeTab === 1}
      <!-- 批量优先级重置页内容 -->
      <div class="fn__block form-item incremental-config-section">
        <div class="config-section">
          <h4>批量随机重置文档优先级</h4>
          <p class="help-text">将指定优先级范围的文档重置为随机的新优先级值</p>
          
          <div class="form-row">
            <div class="form-group">
              <label>当前优先级范围</label>
              <div class="range-inputs">
                <div class="range-input-group">
                  <label for="currentPriorityMin">下限（含）</label>
                  <input 
                    type="number" 
                    id="currentPriorityMin" 
                    bind:value={batchResetCurrentMin} 
                    min="0" 
                    max="10" 
                    step="0.01"
                  />
                </div>
                <div class="range-input-group">
                  <label for="currentPriorityMax">上限（含）</label>
                  <input 
                    type="number" 
                    id="currentPriorityMax" 
                    bind:value={batchResetCurrentMax} 
                    min="0" 
                    max="10" 
                    step="0.01"
                  />
                </div>
              </div>
            </div>
          </div>
          
          <div class="form-row">
            <div class="form-group">
              <label>重置后优先级范围</label>
              <div class="range-inputs">
                <div class="range-input-group">
                  <label for="newPriorityMin">下限（含）</label>
                  <input 
                    type="number" 
                    id="newPriorityMin" 
                    bind:value={batchResetNewMin} 
                    min="0" 
                    max="10" 
                    step="0.01"
                  />
                </div>
                <div class="range-input-group">
                  <label for="newPriorityMax">上限（含）</label>
                  <input 
                    type="number" 
                    id="newPriorityMax" 
                    bind:value={batchResetNewMax} 
                    min="0" 
                    max="10" 
                    step="0.01"
                  />
                </div>
              </div>
            </div>
          </div>
          
          <div class="form-row">
            <div class="form-group button-container">
              {#if isProcessingBatchReset}
                <div class="progress-info">
                  正在处理 {batchResetCurrent} / {batchResetTotal} 篇文档 ({batchResetProgress}%)
                </div>
                <div class="progress-bar-container">
                  <div class="progress-bar" style="width: {batchResetProgress}%"></div>
                </div>
              {:else}
                <button class="reset-button" on:click={batchRandomResetPriority} disabled={isProcessingBatchReset}>开始重置</button>
              {/if}
            </div>
          </div>
          
          <!-- 清空所有文档优先级和漫游数据 -->
          <div class="form-row">
            <div class="form-group">
              <div class="clear-data-section">
                <h4>清空所有文档优先级和漫游数据</h4>
                <p class="help-text">完全卸载本插件前使用这个功能，删除文档优先级、漫游记录和访问记录属性数据。</p>
                <p class="help-text">好的插件，不乱拉屎(≖ᴗ≖๑)</p>
                <div class="button-container">
                  {#if isProcessingClearData}
                    <div class="progress-info">
                      正在清空 {clearDataCurrent} / {clearDataTotal} 篇文档 ({clearDataProgress}%)
                    </div>
                    <div class="progress-bar-container">
                      <div class="progress-bar" style="width: {clearDataProgress}%"></div>
                    </div>
                  {:else}
                    <button class="clear-data-button" on:click={clearAllDocumentData} disabled={isProcessingClearData}>清空所有数据</button>
                  {/if}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    {/if}

    {#if activeTab === 2}
      <!-- 智能推荐设置 -->
      <div class="fn__block form-item incremental-config-section">
        <div class="config-section">
          <h4>基准文档选择</h4>
          <div class="form-row align-center">
            <div class="form-group">
              <label>最近漫游的前 N 篇</label>
              <input
                type="number"
                min="1"
                max="50"
                bind:value={recommendRecentCount}
                disabled={$isLocked}
                readonly={$isLocked}
              />
              <p class="help-text">按 custom-roaming-last 排序，取最新 N 篇</p>
            </div>
            <div class="form-group">
              <label>漫游次数最多的前 M 篇</label>
              <input
                type="number"
                min="1"
                max="50"
                bind:value={recommendTopCount}
                disabled={$isLocked}
                readonly={$isLocked}
              />
              <p class="help-text">按 custom-roaming-count 排序，取次数最多的 M 篇</p>
            </div>
          </div>
        </div>

        <div class="config-section">
          <h4>候选与输出</h4>
          <div class="form-row align-center">
            <div class="form-group">
              <label>推荐（对齐）条数</label>
              <input
                type="number"
                min="3"
                max="100"
                bind:value={recommendTopK}
                disabled={$isLocked}
                readonly={$isLocked}
              />
              <p class="help-text">将被显示，并参与优先级对齐</p>
            </div>
            <div class="form-group">
              <label>候选集上限</label>
              <input
                type="number"
                min="20"
                max="10000"
                bind:value={recommendMaxCandidates}
                disabled={$isLocked}
                readonly={$isLocked}
              />
              <p class="help-text">参与相似度计算的最大文档数</p>
            </div>
            <div class="form-group">
              <label>采样段落上限</label>
              <input
                type="number"
                min="3"
                max="50"
                bind:value={recommendMaxParagraphs}
                disabled={$isLocked}
                readonly={$isLocked}
              />
              <p class="help-text">文档段落采样数量合计不超过该值</p>
            </div>
          </div>
        </div>

        <div class="config-section">
          <h4>优先级对齐</h4>
          <div class="form-row align-center space-between">
            <div class="form-group">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  bind:checked={autoAlignRecommendationPriority}
                  disabled={$isLocked}
                  readonly={$isLocked}
                />
                自动对齐优先级
              </label>
              <p class="help-text">勾选后，每次漫游生成推荐列表后自动按相关性对齐优先级</p>
            </div>
            <button class="b3-button mini-help-btn" on:click={showPriorityAlignHelp} title="优先级对齐说明">?</button>
          </div>
        </div>
      </div>
    {/if}
    
    <div class="b3-dialog__action">
      <button class="b3-button b3-button--cancel" on:click={onCancel}>{pluginInstance.i18n.cancel}</button>
      <div class="fn__space" />
      <button class="b3-button b3-button--text" on:click={onSaveSetting}>{pluginInstance.i18n.save}</button>
    </div>
  </div>
</div>

<style>
  .form-item {
    padding: 8px;
    width: 92%;
    margin: auto;
    font-size: 14px;
  }

  .form-item-tip {
    font-size: 12px !important;
    color: var(--b3-theme-on-background);
  }
  
  .form-item-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  
  .form-item-label {
    flex: 1;
    padding-right: 10px;
  }
  
  .incremental-config-section {
    margin-top: 8px;
  }
  
  h3 {
    font-size: 15px;
    font-weight: 500;
    margin-bottom: 6px;
    color: var(--b3-theme-on-background);
  }
  
  h4 {
    font-size: 14px;
    font-weight: 500;
    margin-bottom: 6px;
    color: var(--b3-theme-on-background);
  }
  
  .help-text {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
    margin-bottom: 10px;
  }

  .checkbox-label {
    display: flex;
    align-items: center;
    gap: 6px;
    font-weight: 500;
    color: var(--b3-theme-on-background);
  }

  .mini-help-btn {
    width: 32px;
    min-width: 32px;
    padding: 0;
    font-weight: 700;
  }
  
  .config-section {
    margin-bottom: 16px;
    padding: 10px;
    border-radius: 4px;
    background-color: var(--b3-theme-surface);
  }
  
  .form-row {
    display: flex;
    gap: 10px;
    margin-bottom: 10px;
  }
  
  .form-group {
    flex: 1;
    display: flex;
    flex-direction: column;
  }
  
  .form-group label {
    margin-bottom: 3px;
    font-size: 12px;
    color: var(--b3-theme-on-surface);
  }
  
  .progress-info {
    margin-bottom: 8px;
    font-weight: 500;
  }
  
  .progress-bar-container {
    height: 10px;
    background-color: var(--b3-theme-background);
    border-radius: 5px;
    overflow: hidden;
    margin-bottom: 8px;
  }
  
  .progress-bar {
    height: 100%;
    background-color: var(--b3-theme-primary);
    border-radius: 5px;
    transition: width 0.5s ease;
  }

  .config__tab-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 1px solid var(--b3-border-color);
    margin-bottom: 12px;
  }

  .tab-items {
    display: flex;
  }

  .lock-btn {
    background: none;
    border: none;
    cursor: pointer;
    font-size: 16px;
    padding: 4px 8px;
    border-radius: 4px;
    opacity: 0.7;
    transition: opacity 0.2s ease, background-color 0.2s ease;
    margin-left: auto;
  }

  .lock-btn:hover {
    opacity: 1;
    background-color: var(--b3-theme-surface-light);
  }

  /* 禁用状态样式 */
  input:disabled,
  textarea:disabled,
  button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  input:readonly,
  textarea:readonly {
    background-color: var(--b3-theme-surface-light);
    color: var(--b3-theme-on-surface-light);
  }
  .tab-item {
    padding: 8px 24px;
    cursor: pointer;
    font-size: 15px;
    color: var(--b3-theme-on-background);
    border-bottom: 2px solid transparent;
    transition: border-color 0.2s, color 0.2s;
  }
  .tab-item.active {
    color: var(--b3-theme-primary);
    border-bottom: 2px solid var(--b3-theme-primary);
    font-weight: bold;
  }
  .label-input-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .right-align-input {
    width: 120px;
    text-align: right;
  }
  .form-row.align-center {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .single-tip {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
    margin: 2px 0 8px 0;
    text-align: left;
  }
  .left-align {
    text-align: left;
    padding-left: 2px;
  }
  .setting-title {
    font-size: 14px;
    font-weight: 500;
    margin-bottom: 6px;
    color: var(--b3-theme-on-background);
  }
  .right-align-input[type="number"] {
    width: 60px;
    text-align: center;
    margin-left: 8px;
  }
  
  /* 批量随机重置文档优先级相关样式 */
  .range-inputs {
    display: flex;
    gap: 20px;
    margin-top: 5px;
  }
  
  .range-input-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  
  .range-input-group label {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
  }
  
  .range-input-group input {
    width: 80px;
    text-align: center;
  }
  
  .button-container {
    display: flex;
    justify-content: flex-start;
    margin-top: 10px;
  }
  
  .reset-button {
    padding: 6px 14px;
    background-color: var(--b3-theme-primary-lighter);
    color: var(--b3-theme-primary);
    border: none;
    border-radius: 3px;
    cursor: pointer;
    font-size: 13px;
    font-weight: 500;
  }
  
  .reset-button:hover {
    background-color: var(--b3-theme-primary-light);
  }
  
  .reset-button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  
  /* 清空所有文档数据相关样式 */
  .clear-data-section {
    margin-top: 20px;
    padding: 15px;
    border: 1px solid var(--b3-border-color);
    border-radius: 6px;
    background-color: var(--b3-theme-surface);
  }
  
  .clear-data-button {
    padding: 8px 16px;
    background-color: #ff6b6b;
    color: white;
    border: none;
    border-radius: 4px;
    cursor: pointer;
    font-size: 14px;
    font-weight: 500;
    transition: background-color 0.2s;
  }
  
  .clear-data-button:hover {
    background-color: #ff5252;
  }
  
  .clear-data-button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
    background-color: #ccc;
  }
  
  @media (max-width: 600px) {
    .form-row.align-center {
      flex-direction: column;
      align-items: stretch;
    }
    .right-align-input {
      width: 100%;
      margin-left: 0;
    }
    .form-item-label, .left-align {
      padding-left: 0;
    }
  }
</style>
