/**
 * 浏览器半：在 DSH 的「设置」与「插件」页里渲染本插件的管理卡片。
 *
 * 为什么是这个文件形态
 * --------------------
 * DSH 的浏览器半不是普通 ESM，而是一个**全局工厂注册**：DSH 在 `<head>` 里注入
 * `window.__ModuleLoader__` 门面，脚本执行时只是登记一个 factory，真正的实例化由
 * 加载器按需完成。因此本文件必须：
 *
 *   1. 用 `window.__ModuleLoader__.load({ id, factory })` 包裹；
 *   2. `id` **必须**与 npm 包名逐字相同（DSH 用它把浏览器半挂到 Loader 行上）；
 *   3. 是**纯 JavaScript**（无 JSX、无 TypeScript）—— 加载器不做编译；
 *   4. 只 `require` 冻结表里提供的模块。这里只用 `react`，从而对宿主包的
 *      增删改名完全免疫（workbuddy / dshmarket 也是这么做的）。
 *
 * 槽位选择
 * --------
 * 1. `settings.section`（**一级设置分区**）—— 主入口。用户要求「key 管理页面在
 *    DSH 的设置里」，这就是设置侧栏里与「通用 / 模型 / 插件」并列的那一类分区，
 *    由 `@deepseek-ai/dsh-client-ui-settings` 声明，`ui-settings-general` 渲染。
 * 2. `plugins.bundle.config`（keyed，键 = npm 包名）—— 「插件」页里本 bundle 的
 *    详情卡片，保留原入口，用户不必猜。
 *
 * 一个必须遵守的宿主约束
 * ----------------------
 * **动态客户端包内不能使用浏览器定时器全局量**（`setTimeout` / `setInterval`
 * 在模块顶层会直接抛错）。因此本卡片不做轮询，只在挂载时与每次操作后刷新；
 * 需要等待的地方一律用 React 的 effect 与 Promise。
 */

window.__ModuleLoader__.load({
  id: 'dsh-longcat-pool',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const BUNDLE_NAME = 'dsh-longcat-pool';
    const NS = 'dsh-longcat-pool';
    const REPOSITORY_URL = 'https://github.com/Phoeky/dsh-sensenova-pool';
    // LongCat 只有一个端点，因此这里只有一张卡。保留数组结构是为了与
    // 状态接口（`upstreamEndpoint().options`）和设置卡片的渲染逻辑兼容。
    const SITES = [
      { id: 'openai', base: '/plugins/dsh-longcat-pool', label: 'siteOpenai' },
    ];

    /** 写入类操作必须带的证明头（回环 Host 校验不足以证明调用方被授过权）。 */
    const ADMIN_HEADER = 'x-longcat-pool-admin';

    // ------------------------------------------------------------------ 样式
    // 全部用宿主主题 token，跟随明暗主题，不硬编码颜色。

    const labelPrimary = 'var(--dsw-alias-label-primary)';
    const labelSecondary = 'var(--dsw-alias-label-secondary)';
    const labelTertiary = 'var(--dsw-alias-label-tertiary)';
    const borderL2 = 'var(--dsw-alias-border-l2)';
    const bgLayer1 = 'var(--dsw-alias-bg-layer-1)';
    const bgLayer2 = 'var(--dsw-alias-bg-layer-2)';

    const rootStyle = { display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0, margin: 0, padding: 0 };
    const hintStyle = { margin: 0, fontSize: 13, lineHeight: '20px', color: labelTertiary };
    const areaStyle = {
      boxSizing: 'border-box',
      width: '100%',
      minHeight: 88,
      padding: '8px 10px',
      border: `1px solid ${borderL2}`,
      borderRadius: 8,
      background: bgLayer1,
      color: labelPrimary,
      font: 'inherit',
      fontSize: 13,
      lineHeight: '20px',
      resize: 'vertical',
    };
    const buttonStyle = {
      boxSizing: 'border-box',
      minHeight: 32,
      padding: '5px 14px',
      border: `1px solid ${borderL2}`,
      borderRadius: 8,
      background: bgLayer1,
      color: labelPrimary,
      font: 'inherit',
      fontSize: 13,
      cursor: 'pointer',
    };
    const buttonPrimaryStyle = {
      ...buttonStyle,
      background: 'var(--dsw-alias-bg-module-platform)',
      fontWeight: 500,
    };
    const smallButtonStyle = { ...buttonStyle, minHeight: 26, padding: '2px 10px', fontSize: 12 };
    /** 模型能力编辑面板：展开在模型条目下方，点「保存」才生效。 */
    const limitEditorStyle = {
      display: 'grid',
      gap: 4,
      width: '100%',
      paddingTop: 10,
      marginTop: 2,
      borderTop: `1px solid ${borderL2}`,
    };
    /** 字段名：参考宿主模型配置页的写法，label 在上、输入框在下。 */
    const fieldLabelStyle = { fontSize: 12, color: labelSecondary, lineHeight: '18px' };
    const fieldHintStyle = { margin: '0 0 6px', fontSize: 12, color: labelTertiary, lineHeight: '16px' };
    const limitInputStyle = {
      boxSizing: 'border-box',
      width: '100%',
      padding: '6px 8px',
      border: `1px solid ${borderL2}`,
      borderRadius: 8,
      background: bgLayer1,
      color: labelPrimary,
      font: 'inherit',
      fontSize: 13,
      lineHeight: '20px',
    };

    /** 把 token 数写成紧凑形式（1048576 → 1M、131072 → 128K），与宿主风格一致。 */
    const formatTokens = (value) => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
      if (value >= 1048576 && value % 1048576 === 0) return `${value / 1048576}M`;
      if (value >= 1024 && value % 1024 === 0) return `${value / 1024}K`;
      return String(value);
    };

    /** 提示用的默认值描述：`1M (1048576)`；紧凑写法已经等于原值时只写一个。 */
    const describeTokens = (value) => {
      const compact = formatTokens(value);
      if (typeof value !== 'number' || !Number.isFinite(value)) return compact;
      return compact === String(value) ? compact : `${compact} (${value})`;
    };
    const rowStyle = {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 10,
      padding: '8px 10px',
      border: `1px solid ${borderL2}`,
      borderRadius: 8,
      background: bgLayer2,
    };
    const listStyle = { display: 'flex', flexDirection: 'column', gap: 6, listStyle: 'none', margin: 0, padding: 0 };
    const codeStyle = {
      fontFamily: 'var(--dsw-alias-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
      fontSize: 12,
      color: labelSecondary,
    };
    /** 分区块：一条细分割线把「接口 / Key / 模型」三块隔开。 */
    const blockStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
      padding: 16,
      border: `1px solid ${borderL2}`,
      borderRadius: 12,
      minWidth: 0,
      background: bgLayer1,
    };
    const blockTitleStyle = { margin: 0, fontSize: 14, fontWeight: 500, lineHeight: '22px', color: labelPrimary };
    /** 只读值框：可整段选中，方便手抄。 */
    const valueStyle = {
      ...codeStyle,
      flex: '1 1 260px',
      minWidth: 0,
      padding: '6px 8px',
      border: `1px solid ${borderL2}`,
      borderRadius: 6,
      background: bgLayer1,
      color: labelPrimary,
      wordBreak: 'break-all',
      userSelect: 'all',
    };
    const pageTitleStyle = { margin: 0, fontSize: 16, fontWeight: 500, lineHeight: '24px', color: labelPrimary };

    /** 状态徽标：颜色区分健康 / 冷却 / 失效。 */
    const badgeStyle = (status) => {
      const tone =
        status === 'healthy'
          ? { fg: 'var(--dsw-alias-label-success, #2ea043)', bg: 'var(--dsw-alias-bg-success, rgba(46,160,67,.12))' }
          : status === 'cooldown'
            ? { fg: 'var(--dsw-alias-label-warning, #bf8700)', bg: 'var(--dsw-alias-bg-warning, rgba(191,135,0,.12))' }
            : { fg: 'var(--dsw-alias-label-danger, #cf222e)', bg: 'var(--dsw-alias-bg-danger, rgba(207,34,46,.12))' };
      return {
        flex: '0 0 auto',
        padding: '1px 8px',
        borderRadius: 10,
        fontSize: 11,
        lineHeight: '18px',
        color: tone.fg,
        background: tone.bg,
      };
    };

    // -------------------------------------------------------------- 网络访问

    async function getJson(path) {
      const response = await fetch(path, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      });
      const value = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error((value && value.error) || `HTTP ${response.status}`);
      return value;
    }

    async function postJson(path, body, adminKey) {
      const headers = { 'Content-Type': 'application/json', accept: 'application/json' };
      if (adminKey) headers[ADMIN_HEADER] = adminKey;
      const response = await fetch(path, {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify(body),
      });
      const value = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error((value && value.error) || `HTTP ${response.status}`);
      return value;
    }

    /**
     * 复制到剪贴板。
     *
     * `navigator.clipboard` 在 `dsh-app://` 这类自定义协议下不一定可用（安全上下文
     * 判定因宿主而异），因此保留 `execCommand` 兜底 —— 它虽然过时，但在 Electron
     * 渲染进程里一直有效。
     */
    async function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch {
        // 落到下面的兜底。
      }
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.top = '-1000px';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.focus();
        area.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        return ok;
      } catch {
        return false;
      }
    }

    // ------------------------------------------------------------------ 卡片

    /**
     * 端点选择 + 管理卡片。
     *
     * LongCat 只有一个端点，因此这里实际只渲染一张卡；保留 Tab 结构是为了
     * 与状态接口（`upstreamEndpoint().options`）和设置卡片的渲染逻辑兼容。
     */
    function SiteTabs({ t, variant }) {
      const [site, setSite] = React.useState(SITES[0].id);
      const tabsId = React.useId();
      const externalLink = (key, href) => h('a', {
        key, href, target: '_blank', rel: 'noopener noreferrer',
        style: { ...smallButtonStyle, display: 'inline-flex', alignItems: 'center', textDecoration: 'none' },
      }, t(key));
      return h('div', { style: rootStyle }, [
        h('div', { key: 'header', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } }, [
          variant === 'section' ? h('h2', { key: 'title', style: pageTitleStyle }, t('nav')) : null,
          h('nav', { key: 'links', 'aria-label': t('projectLinks'), style: { display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8, marginInlineStart: 'auto' } }, [
            externalLink('githubStar', REPOSITORY_URL),
            externalLink('feedback', `${REPOSITORY_URL}/issues/new/choose`),
          ]),
        ]),
        h('p', { key: 'hint', style: hintStyle }, t('sitesHint')),
        h('div', { key: 'tabs', role: 'tablist', 'aria-label': t('sitesTitle'), style: { display: 'flex', gap: 8 } },
          SITES.map((option) => h('button', {
            key: option.id,
            type: 'button',
            role: 'tab',
            id: `${tabsId}-${option.id}`,
            'aria-controls': `${tabsId}-${option.id}-panel`,
            'aria-selected': site === option.id,
            style: site === option.id ? buttonPrimaryStyle : buttonStyle,
            onClick: () => setSite(option.id),
          }, t(option.label)))),
        ...SITES.map((option) => h('div', {
          key: option.id,
          role: 'tabpanel',
          id: `${tabsId}-${option.id}-panel`,
          'aria-labelledby': `${tabsId}-${option.id}`,
          'aria-label': t(option.label),
          hidden: site !== option.id,
        }, h(KeyCard, { key: option.id, t, base: option.base }))),
      ]);
    }

    /**
     * 单站管理卡片：只读上游地址 + 对外接口 + Key 池 + 模型可见性。
     * @param props.t 文案读取器（宿主 locale 绑定）。
     * @param props.base 固定站点的管理路由前缀，组件生命周期内不变。
     */
    function KeyCard({ t, base }) {
      const [draft, setDraft] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [pending, setPending] = React.useState('');
      const [loading, setLoading] = React.useState(true);
      const [query, setQuery] = React.useState('');
      const [confirmClear, setConfirmClear] = React.useState(false);
      const editorId = React.useId();
      const [notice, setNotice] = React.useState(undefined);
      const [error, setError] = React.useState(undefined);
      const [keys, setKeys] = React.useState([]);
      const [summary, setSummary] = React.useState(undefined);
      const [catalog, setCatalog] = React.useState(undefined);
      const [models, setModels] = React.useState([]);
      const [endpoint, setEndpoint] = React.useState(undefined);
      // 仅展示此固定实例的上游地址，不提供切换操作。
      const [upstream, setUpstream] = React.useState(undefined);
      const [adminKey, setAdminKey] = React.useState(undefined);
      const [tested, setTested] = React.useState({});
      // 拖拽排序：记录正在拖的行 id，以及拖到哪一行上（用于高亮落点）。
      const [dragId, setDragId] = React.useState(undefined);
      const [dragOverId, setDragOverId] = React.useState(undefined);
      // 轮换策略：priority（按顺序，拖拽可调）/ round-robin（轮询）
      const [strategy, setStrategy] = React.useState('priority');
      const [copied, setCopied] = React.useState('');
      // 正在编辑窗口/输出上限/识图能力的模型 id 与草稿值（点「保存」才写回）。
      const [limitEditing, setLimitEditing] = React.useState('');
      const [limitWindow, setLimitWindow] = React.useState('');
      const [limitOutput, setLimitOutput] = React.useState('');
      const [limitSupportsImages, setLimitSupportsImages] = React.useState(false);

      const load = React.useCallback(async () => {
        try {
          const status = await getJson(`${base}/status`);
          if (status && Array.isArray(status.keys)) setKeys(status.keys);
          if (status) {
            setSummary(status.summary);
            setCatalog(status.catalog);
            if (Array.isArray(status.models)) setModels(status.models);
            if (status.endpoint) setEndpoint(status.endpoint);
            if (status.upstreamEndpoint) setUpstream(status.upstreamEndpoint);
            if (typeof status.adminKey === 'string') setAdminKey(status.adminKey);
            if (status.strategy === 'priority' || status.strategy === 'round-robin') setStrategy(status.strategy);
          }
          setError(undefined);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
          setLoading(false);
        }
      }, [base]);

      React.useEffect(() => {
        load();
      }, [load]);

      /** 统一的操作包装：置忙、清提示、失败落到 error 而不是抛出。 */
      const run = React.useCallback(
        async (label, work) => {
          setBusy(true);
          setPending(label);
          setConfirmClear(false);
          setNotice(undefined);
          setError(undefined);
          try {
            const message = await work();
            setNotice(message);
            await load();
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
          } finally {
            setBusy(false);
            setPending('');
          }
        },
        [load],
      );

      const addKeys = () =>
        run('add', async () => {
          const value = await postJson(`${base}/keys`, { action: 'add', keys: draft }, adminKey);
          setDraft('');
          const parts = [t('added', { added: String(value.added) })];
          if (value.duplicate > 0) parts.push(t('duplicate', { duplicate: String(value.duplicate) }));
          return parts.join('，');
        });

      const removeKey = (id) =>
        run('remove', async () => {
          await postJson(`${base}/keys`, { action: 'remove', id }, adminKey);
          return t('removed');
        });

      const clearKeys = () =>
        run('clear', async () => {
          await postJson(`${base}/keys`, { action: 'clear' }, adminKey);
          return t('cleared');
        });

      /**
       * 拖拽落点：把 `fromId` 插到 `toId` 的位置。
       *
       * 本地先算出新顺序，再一次性发给后端（`action: 'reorder'`）——
       * 比「逐次 move」少一轮往返，也不会因为中间态被别的请求打断。
       */
      const reorderTo = (fromId, toId) => {
        if (!fromId || !toId || fromId === toId)
          return;
        const ids = keys.map((row) => row.id);
        const from = ids.indexOf(fromId);
        const to = ids.indexOf(toId);
        if (from < 0 || to < 0)
          return;
        ids.splice(from, 1);
        ids.splice(to, 0, fromId);
        return run('reorder', async () => {
          await postJson(`${base}/keys`, { action: 'reorder', order: ids }, adminKey);
          return t('reordered');
        });
      };

      /** 切换轮换策略。 */
      const changeStrategy = (next) =>
        run('strategy', async () => {
          await postJson(`${base}/keys`, { action: 'strategy', strategy: next }, adminKey);
          setStrategy(next);
          return t('strategySaved');
        });

      /** 上移 / 下移一格（拖拽的键盘可达替代）。 */
      const moveBy = (id, delta) => {
        const ids = keys.map((row) => row.id);
        const from = ids.indexOf(id);
        const to = from + delta;
        if (from < 0 || to < 0 || to >= ids.length)
          return;
        ids.splice(from, 1);
        ids.splice(to, 0, id);
        return run('reorder', async () => {
          await postJson(`${base}/keys`, { action: 'reorder', order: ids }, adminKey);
          return t('reordered');
        });
      };

      const refreshCatalog = () =>
        run('refresh', async () => {
          const value = await postJson(`${base}/keys`, { action: 'refresh-catalog' }, adminKey);
          return t('catalogRefreshed', { count: String(value?.catalog?.count ?? 0) });
        });

      const testKey = (id) =>
        run('test', async () => {
          const value = await postJson(`${base}/test`, { id }, adminKey);
          setTested((previous) => ({ ...previous, [id]: value }));
          return value.ok ? t('testOk', { ms: String(value.latencyMs) }) : t('testFail', { message: String(value.message).slice(0, 80) });
        });

      const toggleModel = (id, enabled) =>
        run('model', async () => {
          await postJson(`${base}/keys`, { action: 'set-model', id, enabled }, adminKey);
          return enabled ? t('modelShown', { id }) : t('modelHidden', { id });
        });

      // 模型窗口/输出上限：点「设置」展开草稿，点「保存」才写回。
      // 不做逐键提交 —— 数字输入的中间态（先删空再输入）不该打请求。
      // 打开面板时用紧凑写法（1M / 128K），与宿主模型配置页一致；
      // 用户也可以直接写精确数字，服务端两种都认。
      const openLimits = (model) => {
        setLimitEditing(model.id);
        setLimitWindow(formatTokens(model.contextWindow));
        setLimitOutput(formatTokens(model.maxTokens));
        setLimitSupportsImages(model.supportsImages === true);
      };

      const closeLimits = () => {
        setLimitEditing('');
      };

      const limitsPayload = (model, contextWindow, maxTokens, supportsImages) => ({
        action: 'set-model-limits',
        id: model.id,
        contextWindow: String(contextWindow).trim(),
        maxTokens: String(maxTokens).trim(),
        supportsImages,
      });

      const submitLimits = (model) =>
        run('limits', async () => {
          await postJson(`${base}/keys`, limitsPayload(model, limitWindow, limitOutput, limitSupportsImages), adminKey);
          closeLimits();
          return t('limitsSaved', { id: model.id });
        });

      const resetLimits = (model) =>
        run('limits', async () => {
          // 字段传空 / null = 恢复默认（服务端会归一成「不存覆盖」）。
          await postJson(`${base}/keys`, limitsPayload(model, '', '', null), adminKey);
          closeLimits();
          return t('limitsReset', { id: model.id });
        });

      const copy = async (field, text) => {
        const ok = await copyText(text);
        setCopied(ok ? field : '');
        setNotice(ok ? t('copied') : undefined);
        if (!ok) setError(t('copyFailed'));
      };

      const canSave = !busy && draft.trim() !== '';
      const enabledCount = models.filter((model) => model.enabled).length;
      const search = query.trim().toLowerCase();
      const visibleModels = models.filter((model) => `${model.name} ${model.id}`.toLowerCase().includes(search));
      const endpointReady = endpoint !== undefined && typeof endpoint.baseUrl === 'string' && endpoint.baseUrl !== '';

      return h('div', { style: rootStyle, 'aria-busy': busy || loading }, [
        loading ? h('p', { key: 'loading', role: 'status', style: hintStyle }, t('loading')) : null,
        busy ? h('progress', { key: 'progress', 'aria-label': t('working'), style: { width: '100%', height: 4 } }) : null,
        notice ? h('p', { key: 'notice', role: 'status', style: { ...hintStyle, color: labelSecondary } }, notice) : null,
        error ? h('div', { key: 'error', role: 'alert', style: { ...rowStyle, color: 'var(--dsw-alias-label-danger)' } }, [
          h('span', { key: 'message', style: { flex: '1 1 200px', overflowWrap: 'anywhere' } }, error),
          h('button', { key: 'retry', type: 'button', style: smallButtonStyle, disabled: busy, onClick: load }, t('retry')),
        ]) : null,

        upstream
          ? h('p', { key: 'upstream', style: { ...codeStyle, margin: 0 } }, `${t('epUpstream')}：${upstream.upstream || '—'}`)
          : null,

        summary
          ? h(
              'div',
              { key: 'summary', style: { display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 12, color: labelSecondary } },
              [
                h('span', { key: 'total' }, t('sumTotal', { n: String(summary.total) })),
                h('span', { key: 'healthy' }, t('sumHealthy', { n: String(summary.healthy) })),
                h('span', { key: 'cooling' }, t('sumCooling', { n: String(summary.cooldown) })),
                h('span', { key: 'invalid' }, t('sumInvalid', { n: String(summary.invalid) })),
                catalog
                  ? h('span', { key: 'catalog' }, t('sumCatalog', { source: catalog.source, count: String(catalog.count) }))
                  : null,
              ],
            )
          : null,

        // ---- 对外接口：地址 / 端口 / API Key ------------------------------
        h('details', { key: 'endpoint', style: blockStyle }, [
          h('summary', { key: 'title', style: { ...blockTitleStyle, cursor: 'pointer' } }, t('endpointTitle')),
          h('p', { key: 'hint', style: hintStyle }, t('endpointHint')),

          endpointReady
            ? h('div', { key: 'rows', style: { display: 'flex', flexDirection: 'column', gap: 8 } }, [
                h('div', { key: 'url', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                  h('span', { key: 'label', style: { ...codeStyle, flex: '0 0 84px', color: labelTertiary } }, t('endpointUrl')),
                  h('code', { key: 'value', style: valueStyle }, endpoint.baseUrl),
                  h(
                    'button',
                    {
                      key: 'copy',
                      type: 'button',
                      style: smallButtonStyle,
                      disabled: busy,
                      onClick: () => copy('url', endpoint.baseUrl),
                    },
                    copied === 'url' ? t('copied') : t('copy'),
                  ),
                ]),
                h('div', { key: 'key', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                  h('span', { key: 'label', style: { ...codeStyle, flex: '0 0 84px', color: labelTertiary } }, t('endpointKey')),
                  h('code', { key: 'value', style: valueStyle }, endpoint.apiKey || '—'),
                  h(
                    'button',
                    {
                      key: 'copy',
                      type: 'button',
                      style: smallButtonStyle,
                      disabled: busy || !endpoint.apiKey,
                      onClick: () => copy('key', endpoint.apiKey),
                    },
                    copied === 'key' ? t('copied') : t('copy'),
                  ),
                ]),
              ])
            : !loading ? h('p', { key: 'down', style: { ...hintStyle, color: 'var(--dsw-alias-label-warning)' } }, t('endpointDown')) : null,
        ]),

        // ---- Key 池 -------------------------------------------------------
        h('div', { key: 'pool', style: blockStyle }, [
          h('h3', { key: 'title', style: blockTitleStyle }, t('keysTitle')),
          h('p', { key: 'hint', style: hintStyle }, t('hint')),
          h('textarea', {
            key: 'draft',
            style: areaStyle,
            value: draft,
            'aria-label': t('keysTitle'),
            spellCheck: false,
            rows: 3,
            placeholder: t('placeholder'),
            onChange: (event) => {
              setDraft(event.target.value);
            },
          }),
          h('div', { key: 'actions', style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } }, [
            h(
              'button',
              {
                key: 'save',
                type: 'button',
                style: canSave ? buttonPrimaryStyle : { ...buttonPrimaryStyle, opacity: 0.5, cursor: 'default' },
                disabled: !canSave,
                onClick: addKeys,
              },
              pending === 'add' ? t('working') : t('save'),
            ),
            keys.length > 0
              ? confirmClear
                ? h('div', { key: 'clear-confirm', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                    h('span', { key: 'prompt', style: { ...hintStyle, color: 'var(--dsw-alias-label-warning)' } }, t('clearPrompt')),
                    h('button', { key: 'confirm', type: 'button', style: { ...smallButtonStyle, color: 'var(--dsw-alias-label-danger)' }, disabled: busy, onClick: clearKeys }, t('clearConfirm')),
                    h('button', { key: 'cancel', type: 'button', style: smallButtonStyle, disabled: busy, onClick: () => setConfirmClear(false) }, t('cancel')),
                  ])
                : h('button', { key: 'clear', type: 'button', style: buttonStyle, disabled: busy, onClick: () => setConfirmClear(true) }, t('clear'))
              : null,
          ]),

          keys.length > 0
            ? h('div', { key: 'strategy', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 } }, [
                h('span', { key: 'label', style: hintStyle }, t('strategyLabel')),
                h(
                  'select',
                  {
                    key: 'select',
                    value: strategy,
                    disabled: busy,
                    onChange: (event) => void changeStrategy(event.target.value),
                    style: limitInputStyle,
                    'aria-label': t('strategyLabel'),
                  },
                  [
                    h('option', { key: 'priority', value: 'priority' }, t('strategyPriority')),
                    h('option', { key: 'round-robin', value: 'round-robin' }, t('strategyRoundRobin')),
                  ],
                ),
              ])
            : null,

          keys.length === 0 && !loading
            ? h('p', { key: 'empty', style: hintStyle }, t('empty'))
            : h(
                'ul',
                { key: 'list', style: listStyle },
                keys.map((row, index) => {
                  const probe = tested[row.id];
                  const isDragging = dragId === row.id;
                  const isDropTarget = dragOverId === row.id && dragId !== row.id;
                  return h(
                    'li',
                    {
                      key: row.id,
                      draggable: !busy,
                      style: {
                        ...rowStyle,
                        opacity: isDragging ? 0.45 : 1,
                        borderStyle: isDropTarget ? 'dashed' : 'solid',
                        borderColor: isDropTarget ? 'var(--dsw-alias-label-accent, #0969da)' : borderL2,
                      },
                      onDragStart: (event) => {
                        setDragId(row.id);
                        // 必须有 dataTransfer 数据，Firefox 才允许拖动。
                        event.dataTransfer?.setData('text/plain', row.id);
                        if (event.dataTransfer)
                          event.dataTransfer.effectAllowed = 'move';
                      },
                      onDragOver: (event) => {
                        if (!dragId || dragId === row.id)
                          return;
                        event.preventDefault();
                        if (event.dataTransfer)
                          event.dataTransfer.dropEffect = 'move';
                        if (dragOverId !== row.id)
                          setDragOverId(row.id);
                      },
                      onDragLeave: () => {
                        if (dragOverId === row.id)
                          setDragOverId(undefined);
                      },
                      onDrop: (event) => {
                        event.preventDefault();
                        const from = event.dataTransfer?.getData('text/plain') || dragId;
                        setDragId(undefined);
                        setDragOverId(undefined);
                        if (from)
                          void reorderTo(from, row.id);
                      },
                      onDragEnd: () => {
                        setDragId(undefined);
                        setDragOverId(undefined);
                      },
                    },
                    [
                    h(
                      'span',
                      {
                        key: 'grip',
                        title: t('dragHint'),
                        style: {
                          ...codeStyle,
                          flex: '0 0 auto',
                          cursor: busy ? 'not-allowed' : 'grab',
                          userSelect: 'none',
                          opacity: busy ? 0.4 : 0.7,
                          padding: '0 2px',
                        },
                      },
                      '⠿',
                    ),
                    h(
                      'span',
                      { key: 'rank', style: { ...codeStyle, flex: '0 0 auto', opacity: 0.55, minWidth: 18 } },
                      String(index + 1),
                    ),
                    h('span', { key: 'mask', style: { ...codeStyle, flex: '1 1 auto', wordBreak: 'break-all' } }, row.key),
                    h('span', { key: 'status', style: badgeStyle(row.status) }, t(`status_${row.status}`)),
                    h(
                      'span',
                      { key: 'stats', style: { ...codeStyle, flex: '0 0 auto' } },
                      t('stats', { ok: String(row.stats.successes), total: String(row.stats.requests), limited: String(row.stats.rateLimited) }),
                    ),
                    row.status === 'cooldown' && row.cooldownRemaining > 0
                      ? h('span', { key: 'cd', style: { ...codeStyle, flex: '0 0 auto' } }, t('cooldown', { s: String(row.cooldownRemaining) }))
                      : null,
                    probe
                      ? h(
                          'span',
                          {
                            key: 'probe',
                            style: {
                              ...codeStyle,
                              flex: '0 0 auto',
                              color: probe.ok ? 'var(--dsw-alias-label-success, #2ea043)' : 'var(--dsw-alias-label-danger, #cf222e)',
                            },
                          },
                          probe.ok ? `✓ ${probe.latencyMs}ms` : `✗ ${probe.status || 'err'}`,
                        )
                      : null,
                    h('button', { key: 'test', type: 'button', style: smallButtonStyle, disabled: busy, onClick: () => testKey(row.id) }, t('test')),
                    h(
                      'button',
                      {
                        key: 'up',
                        type: 'button',
                        style: smallButtonStyle,
                        disabled: busy || index === 0,
                        onClick: () => moveBy(row.id, -1),
                        title: t('moveUp'),
                      },
                      '↑',
                    ),
                    h(
                      'button',
                      {
                        key: 'down',
                        type: 'button',
                        style: smallButtonStyle,
                        disabled: busy || index === keys.length - 1,
                        onClick: () => moveBy(row.id, 1),
                        title: t('moveDown'),
                      },
                      '↓',
                    ),
                    h('button', { key: 'del', type: 'button', style: smallButtonStyle, disabled: busy, onClick: () => removeKey(row.id) }, t('remove')),
                  ],
                  );
                }),
              ),
        ]),

        // ---- 模型可见性 ---------------------------------------------------
        h('div', { key: 'models', style: blockStyle }, [
          h('div', { key: 'header', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 } }, [
            h('h3', { key: 'title', style: blockTitleStyle }, t('modelsTitle')),
            h('button', { key: 'refresh', type: 'button', style: smallButtonStyle, disabled: busy || loading, onClick: refreshCatalog }, pending === 'refresh' ? t('working') : t('refreshCatalog')),
          ]),
          h('p', { key: 'hint', style: hintStyle }, t('modelsHint', { count: String(enabledCount), total: String(models.length) })),
          h('input', { key: 'search', type: 'search', value: query, style: limitInputStyle, 'aria-label': t('searchModels'), placeholder: t('searchModels'), onChange: (event) => setQuery(event.target.value) }),
          enabledCount === 0 && models.length > 0
            ? h('p', { key: 'warn', style: { ...hintStyle, color: 'var(--dsw-alias-label-warning, #bf8700)' } }, t('modelsAllHidden'))
            : null,
          models.length === 0 && !loading
            ? h('p', { key: 'empty', style: hintStyle }, t('modelsEmpty'))
            : visibleModels.length === 0 && search
              ? h('div', { key: 'noMatch', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                  h('p', { key: 'text', style: hintStyle }, t('noMatchingModels')),
                  h('button', { key: 'clear', type: 'button', style: smallButtonStyle, onClick: () => setQuery('') }, t('clearSearch')),
                ])
            : h(
                'ul',
                { key: 'list', style: listStyle },
                visibleModels.map((model) =>
                  h(
                    'li',
                    { key: model.id, style: { ...rowStyle, padding: '6px 10px', flexWrap: 'wrap', rowGap: 6 } },
                    [
                      h(
                        'div',
                        { key: 'main', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, width: '100%' } },
                        [
                          h(
                            'label',
                            { key: 'label', style: { display: 'flex', alignItems: 'center', gap: 10, flex: '1 1 220px', minWidth: 0, cursor: 'pointer' } },
                            [
                              h('input', {
                                key: 'box',
                                type: 'checkbox',
                                checked: model.enabled === true,
                                disabled: busy,
                                onChange: (event) => toggleModel(model.id, event.target.checked),
                              }),
                              h('span', { key: 'identity', style: { display: 'flex', flexDirection: 'column', minWidth: 0, gap: 2 } }, [
                                h('span', { key: 'name', style: { fontSize: 13, fontWeight: 500, color: model.enabled ? labelPrimary : labelTertiary, overflowWrap: 'anywhere' } }, model.name),
                                model.name !== model.id ? h('span', { key: 'id', style: { ...codeStyle, overflowWrap: 'anywhere' } }, model.id) : null,
                              ]),
                            ],
                          ),
                          model.supportsImages === true
                            ? h('span', { key: 'visionBadge', style: { ...hintStyle, color: labelSecondary, flex: '0 0 auto' } }, t('limitsVisionBadge'))
                            : null,
                          model.overridden === true
                            ? h('span', { key: 'badge', style: { ...hintStyle, color: labelSecondary, flex: '0 0 auto' } }, t('limitsCustom'))
                            : null,
                          // 窗口/最大输出不进主行：点「设置」展开面板，保存后才生效（issue #4）。
                          h(
                            'button',
                            {
                              key: 'edit',
                              type: 'button',
                              style: { ...smallButtonStyle, flex: '0 0 auto' },
                               disabled: busy,
                               'aria-label': `${t('limitsEdit')} ${model.name}`,
                               'aria-expanded': limitEditing === model.id,
                              onClick: () => (limitEditing === model.id ? closeLimits() : openLimits(model)),
                            },
                            t('limitsEdit'),
                          ),
                        ],
                      ),
                      limitEditing === model.id
                        ? h(
                            'div',
                            { key: 'editor', style: limitEditorStyle },
                            [
                              h('label', { key: 'cwLabel', htmlFor: `${editorId}-window`, style: fieldLabelStyle }, t('limitsWindow')),
                              h('input', {
                                key: 'cw',
                                id: `${editorId}-window`,
                                type: 'text',
                                inputMode: 'numeric',
                                value: limitWindow,
                                placeholder: formatTokens(model.defaults?.contextWindow),
                                disabled: busy,
                                style: limitInputStyle,
                                onChange: (event) => setLimitWindow(event.target.value),
                              }),
                              h('p', { key: 'cwHint', style: fieldHintStyle },
                                t('limitsDefaultHint', { value: describeTokens(model.defaults?.contextWindow) })),
                              h('label', { key: 'mtLabel', htmlFor: `${editorId}-output`, style: fieldLabelStyle }, t('limitsOutput')),
                              h('input', {
                                key: 'mt',
                                id: `${editorId}-output`,
                                type: 'text',
                                inputMode: 'numeric',
                                value: limitOutput,
                                placeholder: formatTokens(model.defaults?.maxTokens),
                                disabled: busy,
                                style: limitInputStyle,
                                onChange: (event) => setLimitOutput(event.target.value),
                              }),
                              h('p', { key: 'mtHint', style: fieldHintStyle },
                                t('limitsDefaultHint', { value: describeTokens(model.defaults?.maxTokens) })),
                              h(
                                'label',
                                {
                                  key: 'visionLabel',
                                  style: {
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 8,
                                    fontSize: 13,
                                    color: labelPrimary,
                                    cursor: 'pointer',
                                    marginTop: 4,
                                  },
                                },
                                [
                                  h('input', {
                                    key: 'vision',
                                    type: 'checkbox',
                                    checked: limitSupportsImages === true,
                                    disabled: busy,
                                    onChange: (event) => setLimitSupportsImages(event.target.checked),
                                  }),
                                  h('span', { key: 'visionText' }, t('limitsSupportsImages')),
                                ],
                              ),
                              h('p', { key: 'visionHint', style: fieldHintStyle },
                                t('limitsSupportsImagesHint', {
                                  value: model.defaults?.supportsImages === true ? t('limitsEnabled') : t('limitsDisabled'),
                                })),
                              h('div', { key: 'actions', style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 2 } }, [
                                h('button', { key: 'reset', type: 'button', style: smallButtonStyle, disabled: busy, onClick: () => resetLimits(model) }, t('limitsResetButton')),
                                h('button', { key: 'cancel', type: 'button', style: smallButtonStyle, disabled: busy, onClick: closeLimits }, t('cancel')),
                                h('button', { key: 'save', type: 'button', style: { ...buttonPrimaryStyle, minHeight: 26, padding: '2px 14px', fontSize: 12 }, disabled: busy, onClick: () => submitLimits(model) }, t('limitsSave')),
                              ]),
                            ],
                          )
                        : null,
                    ],
                  ),
                ),
              ),
        ]),

      ]);
    }

    // ------------------------------------------------------------------ 文案

    const en = {
      projectLinks: 'Project links',
      githubStar: '⭐ Star on GitHub',
      feedback: 'Submit feedback',
      loading: 'Loading key pool…',
      retry: 'Retry',
      searchModels: 'Search models by name or ID',
      noMatchingModels: 'No matching models',
      clearSearch: 'Clear search',
      nav: 'LongCat Key Pool',
      hint: 'Paste one or more LongCat keys (ak_...). Separate them with newlines or commas. Keys at the top are used first; drag a row (or use ↑/↓) to change priority. A key is skipped automatically when it is rate-limited (429) or out of balance (402).',
      placeholder: 'ak_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      save: 'Add keys',
      working: 'Working…',
      clear: 'Remove all',
      clearPrompt: 'Remove all keys?',
      clearConfirm: 'Confirm remove',
      dragHint: 'Drag to set priority — keys at the top are used first',
      strategyLabel: 'Rotation strategy',
      strategyPriority: 'Priority (top key first)',
      strategyRoundRobin: 'Round-robin (spread evenly)',
      strategySaved: 'Strategy saved',
      moveUp: 'Move up (higher priority)',
      moveDown: 'Move down (lower priority)',
      reordered: 'Priority order saved',
      refreshCatalog: 'Refresh model list',
      test: 'Test',
      remove: 'Remove',
      empty: 'No keys yet. Paste at least one above.',
      added: 'Added {added} key(s)',
      duplicate: '{duplicate} already present',
      removed: 'Removed',
      cleared: 'All keys removed',
      catalogRefreshed: 'Model list refreshed ({count} models)',
      testOk: 'Key works ({ms}ms)',
      testFail: 'Failed: {message}',
      sumTotal: 'keys {n}',
      sumHealthy: 'healthy {n}',
      sumCooling: 'cooling {n}',
      sumInvalid: 'invalid {n}',
      sumCatalog: 'catalog: {source} ({count})',
      stats: '{ok}/{total} ok, {limited} limited',
      status_healthy: 'healthy',
      status_cooldown: 'cooling',
      status_invalid: 'invalid',
      cooldown: '{s}s',
      endpointTitle: 'Local endpoint',
      endpointHint: 'An OpenAI-compatible endpoint exposed for other agents. Put the URL and API key into any other agent and it works.',
      endpointUrl: 'Base URL',
      endpointKey: 'API key',
      endpointDown: 'The local endpoint is not running; the keys are still usable inside DSH.',
      copy: 'Copy',
      copied: 'Copied',
      copyFailed: 'Copy failed — select the text and copy manually.',
      sitesTitle: 'Endpoint',
      siteOpenai: 'LongCat (OpenAI-compatible)',
      sitesHint: 'LongCat exposes a single upstream endpoint (https://api.longcat.chat/openai/v1). Multiple keys rotate across requests.',
      epUpstream: 'Upstream',
      keysTitle: 'Key pool',
      modelsTitle: 'Models in the picker',
      modelsHint: '{count} of {total} models are shown. Context window, max output, and vision support are editable per model.',
      modelsAllHidden: 'Every model is hidden — the picker will be empty until you re-enable one.',
      modelsEmpty: 'No models yet. Add a key and refresh the list.',
      modelShown: '{id} is now shown',
      modelHidden: '{id} is hidden',
      limitsEdit: 'Settings',
      limitsWindow: 'Context window',
      limitsOutput: 'Max output tokens',
      limitsSupportsImages: 'Support vision (image input)',
      limitsSupportsImagesHint: 'Default: {value}. Enable only when the model accepts image input.',
      limitsVisionBadge: 'Vision',
      limitsEnabled: 'enabled',
      limitsDisabled: 'disabled',
      limitsDefaultHint: 'Default {value}. Accepts 1M / 128K; clear the field to restore it.',
      limitsSave: 'Save',
      limitsResetButton: 'Restore default',
      limitsReset: 'Restored default settings for {id}',
      limitsSaved: 'Saved settings for {id}',
      limitsCustom: '(custom)',
      cancel: 'Cancel',
    };

    const zh = {
      projectLinks: '项目链接',
      githubStar: '⭐ GitHub 点亮 Star',
      feedback: '提交反馈',
      loading: '正在加载 Key 池…',
      retry: '重试',
      searchModels: '搜索模型名称或 ID',
      noMatchingModels: '没有匹配的模型',
      clearSearch: '清除搜索',
      nav: 'LongCat（Key 轮换池）',
      hint: '粘贴一把或多把 LongCat key（ak_…），用换行或逗号分隔。排在越上面的 key 越先用；拖动某一行（或点 ↑/↓）可调整优先级。某把 key 遇 429 限流 / 402 余额不足时会自动跳过，用下一把。',
      placeholder: 'ak_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      save: '添加 Key',
      working: '处理中…',
      clear: '清空全部',
      clearPrompt: '确定清空全部 Key？',
      clearConfirm: '确认清空',
      dragHint: '拖动调整优先级 —— 排在越上面的 Key 越先用',
      strategyLabel: '轮换策略',
      strategyPriority: '按优先级（先用排在前面的）',
      strategyRoundRobin: '轮询（平均分给所有 Key）',
      strategySaved: '策略已保存',
      moveUp: '上移（提高优先级）',
      moveDown: '下移（降低优先级）',
      reordered: '优先级顺序已保存',
      refreshCatalog: '刷新模型列表',
      test: '测试',
      remove: '删除',
      empty: '还没有 key，请在上方粘贴至少一把。',
      added: '已添加 {added} 把 key',
      duplicate: '其中 {duplicate} 把已存在',
      removed: '已删除',
      cleared: '已清空全部 key',
      catalogRefreshed: '模型列表已刷新（{count} 个模型）',
      testOk: '这把 key 可用（{ms}ms）',
      testFail: '失败：{message}',
      sumTotal: '共 {n} 把',
      sumHealthy: '健康 {n}',
      sumCooling: '冷却 {n}',
      sumInvalid: '失效 {n}',
      sumCatalog: '目录：{source}（{count}）',
      stats: '{ok}/{total} 成功，{limited} 次限流',
      status_healthy: '健康',
      status_cooldown: '冷却中',
      status_invalid: '已失效',
      cooldown: '{s}s',
      endpointTitle: '本地接口',
      endpointHint: '对外提供的 OpenAI 兼容接口。把 url 和 API Key 填进其他 Agent 即可直接使用。',
      endpointUrl: '接口地址',
      endpointKey: 'API Key',
      endpointDown: '本地接口未启动；Key 在 DSH 内仍可正常使用。',
      copy: '复制',
      copied: '已复制',
      copyFailed: '复制失败，请手动选中文本复制。',
      sitesTitle: '端点',
      siteOpenai: 'LongCat（OpenAI 兼容）',
      sitesHint: 'LongCat 只有一个上游端点（https://api.longcat.chat/openai/v1）。多把 Key 会在请求之间自动轮换。',
      epUpstream: '上游地址',
      keysTitle: 'Key 池',
      modelsTitle: '下拉中的模型',
      modelsHint: '共 {total} 个模型，当前展示 {count} 个。窗口、最大输出与识图能力可逐模型修改。',
      modelsAllHidden: '所有模型都被隐藏了，模型选择器会是空的 —— 至少勾回一个。',
      modelsEmpty: '还没有模型，请先添加 key 并刷新列表。',
      limitsEdit: '设置',
      limitsWindow: '上下文窗口',
      limitsOutput: '最大输出 token 数',
      limitsSupportsImages: '支持识图（图片输入）',
      limitsSupportsImagesHint: '默认{value}；仅在确认模型实际支持图片输入时勾选。',
      limitsVisionBadge: '识图',
      limitsEnabled: '开启',
      limitsDisabled: '关闭',

      limitsDefaultHint: '默认 {value}，支持 1M / 128K 写法，留空即恢复默认。',
      limitsSave: '保存',
      limitsResetButton: '恢复默认',
      limitsReset: '已恢复 {id} 的默认设置',
      limitsSaved: '已保存 {id} 的模型设置',
      limitsCustom: '（自定义）',
      cancel: '取消',
      modelShown: '已展示 {id}',
      modelHidden: '已隐藏 {id}',
    };

    // ------------------------------------------------------------ 错误隔离

    const NOOP_DISPOSER = () => {};

    /**
     * 把一次客户端注册包进错误边界。
     *
     * 槽位 API 若在未来版本变化，这里会退化成一条 console.error，
     * 而不是把异常抛进 DSH 的插件加载器（那会弹整页的红色「插件加载失败」）。
     */
    function guardClientContribution(label, work) {
      try {
        return work();
      } catch (cause) {
        console.error(`[${BUNDLE_NAME}] 客户端注册失败（不影响模型可用）: ${label}`, cause);
        return NOOP_DISPOSER;
      }
    }

    const name = 'dsh-longcat-pool-client';

    const inject = ['slots', 'locale'];

    function apply(ctx) {
      // 文案字典：注册后即可用 ctx.locale.bind 取 t。
      guardClientContribution('locale', () => {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${BUNDLE_NAME}: dictionaries`);
      });

      const t = ctx.locale.bind(NS);

      // 槽位一（主入口）：设置侧栏里的一级分区，与「通用 / 模型 / 插件」并列。
      guardClientContribution('settings.section', () => {
        ctx.slots.inject('settings.section', () =>
          guardClientContribution('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: 'longcat-pool',
                // 排在「通用(0) / 模型 / 账号 / 插件」之后，避免挤掉宿主自己的顺序。
                order: 40,
                // 侧栏栏目名用包名：设置里一眼能对上是哪个插件。
                // 页内标题仍用中文名（见 t('nav')），两者刻意不同。
                label: () => BUNDLE_NAME,
                locale: NS,
                inject: () => ({ t }),
              },
              ({ t: seat }) => h(SiteTabs, { t: seat, variant: 'section' }),
            ),
          ),
        );
      });

      // 槽位二：插件页里本 bundle 的配置区（0.1.6+ 的现行位置）。
      guardClientContribution('plugins.bundle.config', () => {
        ctx.slots.inject('plugins.bundle.config', () =>
          guardClientContribution('plugins.bundle.config', () =>
            ctx.slots.register(
              {
                name: 'plugins.bundle.config',
                key: BUNDLE_NAME,
                locale: NS,
                inject: () => ({ t }),
              },
              ({ view, t: seat }) => (view === 'summary' ? seat('sitesHint') : h(SiteTabs, { t: seat, variant: 'card' })),
            ),
          ),
        );
      });

    }

    return { name, inject, apply, BUNDLE_NAME };
  },
});
