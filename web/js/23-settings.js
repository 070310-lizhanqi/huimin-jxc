'use strict';
/* web/js/23-settings.js —— 功能设置页（从 23-price.js 拆出：单据编号 / 打印抬头 / 用户与权限 / 开放注册 / 数据备份与恢复）
 * 拆分本身不改行为：原 23-price.js 内 SettingsPage 整段平移至此。
 * 共享量（store/api/toast/confirmBox/auth/ElMessageBox 等）均为更早脚本的全局量，
 * 备份恢复轮询句柄 restorePollTimers/pollRestore 只在 SettingsPage 内部使用，不跨文件共享。
 * 注意：必须加载在 24-login.js 之前（登录页路由引用 SettingsPage）。 */
/* 功能设置页（单据编号 / 打印抬头）——由 inject-settings.js 注入 app.js */
const SettingsPage = {
  setup() {
    const tab = ref('prefix');
    const loading = ref(false);
    const saving = ref(false);
    const prefix = reactive({});
    const noMode = ref('day');
    const print = reactive({ company: '', address: '', phone: '', footer: '', showLogo: true });
    const permissions = reactive({ hideCostForClerk: true });
    const permBusy = ref(false);
    const defaults = ref({});
    const DOC_LABELS = {
      stockin: '采购入库',
      stockout: '销售出库',
      transfer: '转仓调拨',
      adjust: '库存调整',
      stocktake: '库存盘点',
      porder: '采购订单',
      sorder: '销售订单',
      pin: '采购退货',
      sret: '销售退货',
      otherin: '其它入库',
      otherout: '其它出库',
      assembly: '生产组装',
      stockinit: '期初库存',
      quo: '报价单',
      outapply: '出库申请单',
      prodtask: '生产任务',
    };
    const ORDER = [
      'stockin',
      'stockout',
      'porder',
      'sorder',
      'pin',
      'sret',
      'transfer',
      'adjust',
      'stocktake',
      'otherin',
      'otherout',
      'assembly',
      'stockinit',
      'quo',
      'outapply',
      'prodtask',
    ];

    async function load() {
      loading.value = true;
      try {
        const r = await api.get('/setting/get', { teamId: store.teamId });
        Object.keys(prefix).forEach((k) => delete prefix[k]);
        Object.assign(prefix, r.prefix || {});
        defaults.value = r.defaults || {};
        noMode.value = r.noMode || 'day';
        Object.assign(print, r.print || {});
        if (r.permissions) {
          permissions.hideCostForClerk = r.permissions.hideCostForClerk !== false;
          store.permissions.hideCostForClerk = permissions.hideCostForClerk;
        }
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        loading.value = false;
      }
    }

    async function savePrefix() {
      if (!isAdmin.value) return toast('仅管理员可修改设置', 'error');
      saving.value = true;
      try {
        const r = await api.post('/setting/prefix', { teamId: store.teamId, prefix: { ...prefix } });
        Object.assign(prefix, r.prefix || {});
        toast('单据编号已保存');
      } catch (e) {
        toast(forbiddenErr(e) || e.message, 'error');
      } finally {
        saving.value = false;
      }
    }

    async function saveNoMode() {
      if (!isAdmin.value) return toast('仅管理员可修改设置', 'error');
      saving.value = true;
      try {
        await api.post('/setting/no-mode', { teamId: store.teamId, noMode: noMode.value });
        toast('编号重置方式已保存');
      } catch (e) {
        toast(forbiddenErr(e) || e.message, 'error');
      } finally {
        saving.value = false;
      }
    }

    async function savePrint() {
      if (!isAdmin.value) return toast('仅管理员可修改设置', 'error');
      saving.value = true;
      try {
        await api.post('/setting/print', { teamId: store.teamId, print: { ...print } });
        toast('打印抬头已保存');
      } catch (e) {
        toast(forbiddenErr(e) || e.message, 'error');
      } finally {
        saving.value = false;
      }
    }

    async function reset(scope) {
      if (!isAdmin.value) return toast('仅管理员可修改设置', 'error');
      // 一键重置所有设置是不可逆操作，必须二次确认（对齐恢复备份的交互等级）
      const label =
        scope === 'all'
          ? '所有设置（编号前缀 + 编号方式 + 打印抬头）'
          : scope === 'prefix'
            ? '所有单据编号前缀'
            : scope === 'noMode'
              ? '编号方式'
              : '打印抬头';
      if (!(await confirmBox(`确定要恢复${label}为默认值吗？此操作不可撤销。`, '恢复默认设置'))) return;
      try {
        const r = await api.post('/setting/reset', { teamId: store.teamId, scope });
        Object.keys(prefix).forEach((k) => delete prefix[k]);
        Object.assign(prefix, r.prefix || {});
        noMode.value = r.noMode || 'day';
        Object.assign(print, r.print || {});
        if (r.permissions) {
          permissions.hideCostForClerk = r.permissions.hideCostForClerk !== false;
          store.permissions.hideCostForClerk = permissions.hideCostForClerk;
        }
        toast('已恢复默认');
      } catch (e) {
        toast(forbiddenErr(e) || e.message, 'error');
      }
    }

    /** 预览编号样例 */
    function sample(type) {
      const p = prefix[type] || defaults.value[type] || 'NO';
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
      const ym = ymd.slice(0, 6);
      const datePart = noMode.value === 'none' ? '' : noMode.value === 'month' ? ym : ymd;
      return `${p}${datePart}0001`;
    }

    const rows = computed(() => {
      const seen = new Set();
      const out = [];
      for (const t of ORDER) {
        if (seen.has(t) || !defaults.value[t]) continue;
        seen.add(t);
        out.push({ type: t, label: DOC_LABELS[t] || t });
      }
      return out;
    });

    /* ---- 用户与权限 ---- */
    const users = ref([]);
    const userLoading = ref(false);
    const userBusy = ref(false);
    const userDialog = ref(false);
    const userForm = reactive({ username: '', password: '', role: 'clerk' });
    const pwdDialog = ref(false);
    const pwdForm = reactive({ oldPassword: '', newPassword: '', newPassword2: '' });

    async function loadUsers() {
      if (!auth.user || !isAdmin.value) {
        users.value = [];
        return;
      }
      userLoading.value = true;
      try {
        users.value = await api.get('/auth/users');
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        userLoading.value = false;
      }
    }

    function openUserDialog() {
      userForm.username = '';
      userForm.password = '';
      userForm.role = 'clerk';
      userDialog.value = true;
    }

    async function saveUser() {
      if (!userForm.username.trim()) {
        toast('请输入用户名', 'error');
        return;
      }
      if (userForm.password.length < 8) {
        toast('密码至少 8 位', 'error');
        return;
      }
      userBusy.value = true;
      try {
        await api.post('/auth/users', {
          username: userForm.username.trim(),
          password: userForm.password,
          role: userForm.role,
        });
        toast('已添加用户');
        userDialog.value = false;
        await loadUsers();
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        userBusy.value = false;
      }
    }

    /* B-前6：删除走 confirmDeleteRow（确认标题 '删除用户' 保留） */
    function removeUser(row) {
      return confirmDeleteRow(
        `确定删除用户「${row.name}」？该账号将无法再登录。`,
        () => api.del(`/auth/users/${row.id}`),
        loadUsers,
        '删除用户',
      );
    }

    function openPwdDialog() {
      pwdForm.oldPassword = '';
      pwdForm.newPassword = '';
      pwdForm.newPassword2 = '';
      pwdDialog.value = true;
    }

    async function savePassword() {
      if (pwdForm.newPassword.length < 8) {
        toast('新密码至少 8 位', 'error');
        return;
      }
      if (pwdForm.newPassword !== pwdForm.newPassword2) {
        toast('两次输入的新密码不一致', 'error');
        return;
      }
      userBusy.value = true;
      try {
        const r = await api.post('/auth/password', {
          oldPassword: pwdForm.oldPassword,
          newPassword: pwdForm.newPassword,
        });
        // B-前5：改密会吊销旧令牌，服务端已把重签的新令牌经 Set-Cookie 下发，
        // 浏览器自动存，body 里的 token 前端直接忽略，不再写 localStorage
        toast('密码已修改');
        pwdDialog.value = false;
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        userBusy.value = false;
      }
    }

    const isAdmin = computed(() => auth.user?.role === 'admin');
    /** 后端 403（A/D 组并行加的 requireAdmin 守卫）转友好提示：只弹 toast，不让页面报错白屏 */
    function forbiddenErr(e) {
      const m = String((e && e.message) || '');
      return /403|Forbidden|仅管理员|权限不足|没有权限/.test(m) ? '权限不足：仅管理员可执行此操作' : '';
    }
    /** 系统所有者 = 首个账套（teamId 1）的管理员 */
    const isOwner = computed(() => auth.user?.teamId === 1 && auth.user?.role === 'admin');

    async function savePermissions() {
      if (!isAdmin.value) return toast('仅管理员可修改权限', 'error');
      permBusy.value = true;
      try {
        const r = await api.post('/setting/permissions', {
          teamId: store.teamId,
          hideCostForClerk: permissions.hideCostForClerk,
        });
        permissions.hideCostForClerk = r.permissions?.hideCostForClerk !== false;
        store.permissions.hideCostForClerk = permissions.hideCostForClerk;
        await refreshBase(['products']);
        toast('员工权限已保存');
      } catch (e) {
        permissions.hideCostForClerk = !permissions.hideCostForClerk;
        toast(forbiddenErr(e) || e.message, 'error');
      } finally {
        permBusy.value = false;
      }
    }

    /* ---- 开放注册（邀请码）管理 ---- */
    /* B-安14：后端 GET 不再回显邀请码明文，只返回 enabled 与是否已设置。
       前端只存「是否已设置」状态，输入框永远不回填原码；留空 = 保持原码不变。 */
    const regConf = reactive({ enabled: false, inviteCode: '', hasInviteCode: false });
    const regLoading = ref(false);
    const regBusy = ref(false);

    async function loadRegConf() {
      if (!isOwner.value) return;
      regLoading.value = true;
      try {
        const r = await api.get('/auth/register-conf');
        regConf.enabled = !!r.enabled;
        // 兼容旧后端回显：只取「是否已设置」，绝不把回显的明文填进输入框
        regConf.hasInviteCode = r.hasInviteCode ?? !!r.inviteCode;
        regConf.inviteCode = '';
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        regLoading.value = false;
      }
    }

    async function saveRegConf() {
      const code = regConf.inviteCode.trim();
      if (regConf.enabled) {
        if (code) {
          if (!/^[A-Za-z0-9-]{6,32}$/.test(code)) {
            toast('邀请码需 6-32 位（字母/数字/短横线）', 'error');
            return;
          }
        } else if (!regConf.hasInviteCode) {
          toast('请设置邀请码（6-32 位，字母/数字/短横线）', 'error');
          return;
        }
        // code 为空且已设置 → 不传 inviteCode，保持原码不变
      }
      regBusy.value = true;
      try {
        const body = { enabled: regConf.enabled };
        if (code) body.inviteCode = code;
        const r = await api.post('/auth/register-conf', body);
        regConf.enabled = !!r.enabled;
        regConf.hasInviteCode = r.hasInviteCode ?? (regConf.enabled ? (code ? true : regConf.hasInviteCode) : false);
        regConf.inviteCode = '';
        toast(regConf.enabled ? '已开放注册，请把邀请码发给需要开账套的人' : '已关闭注册');
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        regBusy.value = false;
      }
    }

    /* ---- 数据备份与恢复 ---- */
    const backups = ref([]);
    const backupDir = ref('');
    const autoBackup = ref(null);
    const backupLoading = ref(false);
    const backupBusy = ref(false);
    /** 恢复重连轮询的句柄（setup 顶层持有，卸载时统一清理） */
    const restorePollTimers = [];
    let restorePollStopped = false;
    /** 轮询耗尽后置 true，模板显示「再次尝试」按钮（A-前12） */
    const restoreFailed = ref(false);
    /** 服务重启期间请求会失败，轮询等它回来后刷新页面拿新状态 */
    const pollRestore = (retries) => {
      if (restorePollStopped) return;
      api
        .get('/auth/status')
        .then(() => {
          if (!restorePollStopped) location.reload();
        })
        .catch(() => {
          if (restorePollStopped) return;
          if (retries <= 0) {
            // 30 次 × 2 秒 = 60 秒仍未恢复：明确提示去向，不再静默停住
            restoreFailed.value = true;
            toast('服务 60 秒未恢复，请手动刷新或检查服务日志', 'error');
            return;
          }
          restorePollTimers.push(setTimeout(() => pollRestore(retries - 1), 2000));
        });
    };
    /** 轮询耗尽后用户点的「再次尝试」：清掉失败态，再跑一轮 30 次 × 2 秒 */
    function retryRestore() {
      if (restorePollStopped) return;
      restoreFailed.value = false;
      pollRestore(30);
    }
    onBeforeUnmount(() => {
      restorePollStopped = true;
      for (const t of restorePollTimers) clearTimeout(t);
      restorePollTimers.length = 0;
    });

    const fmtSize = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1024).toFixed(0) + ' KB');
    const fmtBackupName = (f) => {
      const m = f.match(/^backup-(auto-)?(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-[a-z0-9]{4})?\.db$/);
      if (!m) return f;
      return `${m[2]}-${m[3]}-${m[4]} ${m[5]}:${m[6]}:${m[7]}${m[1] ? '（自动）' : ''}`;
    };

    async function loadBackups() {
      backupLoading.value = true;
      try {
        const r = await api.get('/backup/list');
        backups.value = r.rows || [];
        backupDir.value = r.dir || '';
        autoBackup.value = r.autoBackup || null;
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        backupLoading.value = false;
      }
    }

    async function createBackup() {
      backupBusy.value = true;
      try {
        await api.post('/backup/create');
        toast('备份完成');
        await loadBackups();
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        backupBusy.value = false;
      }
    }

    function downloadBackup(row) {
      api
        .download(`/backup/download?file=${encodeURIComponent(row.file)}`, row.file)
        .then(() => toast('已开始下载'))
        .catch((e) => toast(e.message, 'error'));
    }

    async function restoreBackup(row) {
      const label = fmtBackupName(row.file);
      if (
        !(await confirmBox(
          `确定恢复到备份「${label}」吗？当前数据将被该备份完全覆盖，服务会自动重启。建议先点一次「立即备份」保留现状。`,
          '恢复备份',
        ))
      )
        return;
      // 二次验密：恢复不可逆，要求再输一次当前账号密码（服务端同样强校验）
      let password;
      try {
        const r = await ElMessageBox.prompt(
          '恢复会整体覆盖当前数据且不可撤销，请输入你的登录密码以确认：',
          '安全确认',
          {
            confirmButtonText: '确认恢复',
            cancelButtonText: '取消',
            inputType: 'password',
            inputPlaceholder: '当前账号密码',
          },
        );
        password = (r.value || '').trim();
      } catch {
        return;
      }
      if (!password) return toast('未输入密码，已取消恢复', 'warning');
      restoreFailed.value = false;
      backupBusy.value = true;
      try {
        await api.post('/backup/restore', { file: row.file, password });
        toast('恢复已排队，服务正在重启……页面稍后自动重连');
        // 服务重启期间请求会失败，轮询等它回来后刷新页面拿新状态。
        // stopped 必须是 setup 顶层变量、由组件级 onBeforeUnmount 置位：
        // 原先把 onBeforeUnmount 注册在异步点击处理器里，Vue 无活动实例时会静默忽略，
        // 路由切走后轮询照样跑完 63 秒
        const timer = setTimeout(() => pollRestore(30), 3000);
        restorePollTimers.push(timer);
      } catch (e) {
        toast(e.message, 'error');
        backupBusy.value = false;
      }
    }

    async function deleteBackup(row) {
      if (!(await confirmBox(`删除备份「${fmtBackupName(row.file)}」？删除后不可找回。`, '删除备份'))) return;
      try {
        await api.del(`/backup/${encodeURIComponent(row.file)}`);
        toast('已删除');
        await loadBackups();
      } catch (e) {
        toast(e.message, 'error');
      }
    }

    /* ---- 操作审计日志（仅管理员） ---- */
    const auditLogs = ref([]);
    const auditLoading = ref(false);
    const auditPage = ref(1);
    const auditTotal = ref(0);
    const auditKw = ref('');
    const auditAction = ref('');

    async function loadAuditLogs(page) {
      if (!isAdmin.value) return;
      if (typeof page === 'number') auditPage.value = Math.max(1, page);
      auditLoading.value = true;
      try {
        const r = await api.get('/audit-logs', {
          teamId: store.teamId,
          page: auditPage.value,
          rows: 20,
          kw: auditKw.value.trim(),
          action: auditAction.value.trim(),
        });
        auditLogs.value = r.rows || [];
        auditTotal.value = Number(r.total || 0);
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        auditLoading.value = false;
      }
    }

    onMounted(load);
    return {
      tab,
      loading,
      saving,
      prefix,
      noMode,
      print,
      defaults,
      rows,
      sample,
      savePrefix,
      saveNoMode,
      savePrint,
      reset,
      store,
      auth,
      isAdmin,
      isOwner,
      permissions,
      permBusy,
      savePermissions,
      users,
      userLoading,
      userBusy,
      userDialog,
      userForm,
      pwdDialog,
      pwdForm,
      loadUsers,
      openUserDialog,
      saveUser,
      removeUser,
      openPwdDialog,
      savePassword,
      regConf,
      regLoading,
      regBusy,
      loadRegConf,
      saveRegConf,
      backups,
      backupDir,
      autoBackup,
      backupLoading,
      backupBusy,
      loadBackups,
      createBackup,
      downloadBackup,
      restoreBackup,
      deleteBackup,
      restoreFailed,
      retryRestore,
      auditLogs,
      auditLoading,
      auditPage,
      auditTotal,
      auditKw,
      auditAction,
      loadAuditLogs,
      fmtSize,
      fmtBackupName,
    };
  },
  template: `
  <div class="page-card">
    <div class="page-head">
      <div class="hd-title">功能设置</div>
      <div class="tabs">
        <span class="tb" :class="{ on: tab === 'prefix' }" @click="tab = 'prefix'">单据编号</span>
        <span class="tb" :class="{ on: tab === 'print' }" @click="tab = 'print'">打印抬头</span>
        <span class="tb" :class="{ on: tab === 'user' }" @click="tab = 'user'; loadUsers(); loadRegConf()">用户与权限</span>
        <span v-if="isAdmin" class="tb" :class="{ on: tab === 'backup' }" @click="tab = 'backup'; loadBackups()">数据备份</span>
        <span v-if="isAdmin" class="tb" :class="{ on: tab === 'audit' }" @click="tab = 'audit'; loadAuditLogs(1)">操作审计</span>
      </div>
      <div class="hd-right">
        <button v-if="isAdmin" class="btn" @click="reset('all')">恢复默认</button>
      </div>
    </div>

    <!-- 单据编号 -->
    <div v-if="tab === 'prefix'" class="card">
      <div class="card-title" style="margin-bottom:10px">单据编号规则</div>
      <div class="filterbar" style="border:none;padding:0 0 8px">
        <span class="muted" style="font-size:12.5px">流水号重置：</span>
        <el-select v-model="noMode" style="width:150px" :disabled="!isAdmin" @change="saveNoMode">
          <el-option value="day" label="按日重置"/>
          <el-option value="month" label="按月重置"/>
          <el-option value="none" label="永不清零"/>
        </el-select>
        <span class="muted" style="font-size:12px">例：{{ sample('stockout') }}</span>
      </div>

      <table class="tbl">
        <thead><tr><th>单据类型</th><th style="width:160px">前缀</th><th style="width:160px">默认</th><th>编号样例</th></tr></thead>
        <tbody>
          <tr v-for="r in rows" :key="r.type">
            <td>{{ r.label }}</td>
            <td><input class="finp" v-model="prefix[r.type]" maxlength="4" style="width:100%;text-transform:uppercase" :placeholder="defaults[r.type]" :disabled="!isAdmin"/></td>
            <td class="muted">{{ defaults[r.type] }}</td>
            <td class="muted" style="font-family:Consolas,monospace">{{ sample(r.type) }}</td>
          </tr>
          <tr v-if="!rows.length"><td colspan="4"><div class="empty">加载中…</div></td></tr>
        </tbody>
      </table>
      <div class="de-add" style="margin-top:12px">
        <span class="muted" style="font-size:12.5px">前缀支持 1-4 位字母或数字；留空则用默认值。<template v-if="!isAdmin">仅管理员可修改设置。</template></span>
        <span class="fb-gap"></span>
        <button class="btn primary" :disabled="saving || !isAdmin" @click="savePrefix">{{ saving ? '保存中…' : '保存编号规则' }}</button>
      </div>
    </div>

    <!-- 打印抬头 -->
    <div v-else-if="tab === 'print'" class="card">
      <div class="card-title" style="margin-bottom:10px">打印抬头（显示在单据打印页顶部）</div>
      <div class="de-grid">
        <div class="fi"><label>公司名称</label><div class="fc"><input v-model="print.company" placeholder="如：深圳市展惠商贸有限公司" maxlength="60" :disabled="!isAdmin"/></div></div>
        <div class="fi"><label>联系电话</label><div class="fc"><input v-model="print.phone" placeholder="如：0755-12345678" maxlength="40" :disabled="!isAdmin"/></div></div>
        <div class="fi span-all"><label>公司地址</label><div class="fc"><input v-model="print.address" placeholder="如：深圳市南山区科技园" maxlength="120" :disabled="!isAdmin"/></div></div>
        <div class="fi span-all"><label>页脚备注</label><div class="fc"><input v-model="print.footer" placeholder="如：本单为业务往来凭证，如有疑问请及时联系。" maxlength="200" :disabled="!isAdmin"/></div></div>
        <div class="fi"><label>显示 Logo</label><div class="fc"><el-switch v-model="print.showLogo" :disabled="!isAdmin"/></div></div>
      </div>
      <div class="de-add" style="margin-top:12px">
        <span class="muted" style="font-size:12.5px">打印页会读取这些信息；未填写则不显示。<template v-if="!isAdmin">仅管理员可修改设置。</template></span>
        <span class="fb-gap"></span>
        <button class="btn primary" :disabled="saving || !isAdmin" @click="savePrint">{{ saving ? '保存中…' : '保存打印抬头' }}</button>
      </div>

      <!-- 打印预览 -->
      <div class="card-title" style="margin:20px 0 10px">效果预览</div>
      <div style="border:1px solid var(--border);border-radius:6px;padding:20px;background:#fff;max-width:720px">
        <div style="display:flex;align-items:center;gap:10px;border-bottom:1px solid #e8eaed;padding-bottom:10px;margin-bottom:10px">
          <span v-if="print.showLogo" style="width:34px;height:34px;border-radius:50%;background:var(--brand);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700">橙</span>
          <div>
            <div style="font-size:15px;font-weight:600">{{ print.company || '（未填写公司名称）' }}</div>
            <div class="muted" style="font-size:12px">{{ print.address || '（未填写地址）' }}<template v-if="print.phone"> · {{ print.phone }}</template></div>
          </div>
        </div>
        <div style="text-align:center;font-size:16px;font-weight:600;margin:10px 0 4px">销售出库单</div>
        <div style="text-align:center;color:#98a2ad;font-size:12px;margin-bottom:12px">单号：{{ sample('stockout') }} 　日期：2026-10-17</div>
        <table class="tbl" style="border:1px solid #e8eaed">
          <thead><tr><th>商品</th><th class="r">数量</th><th class="r">单价</th><th class="r">金额</th></tr></thead>
          <tbody>
            <tr><td>示例商品</td><td class="r">10</td><td class="r">¥80.00</td><td class="r">¥800.00</td></tr>
          </tbody>
        </table>
        <div class="muted" style="font-size:12px;margin-top:10px;text-align:center">{{ print.footer || '（未填写页脚）' }}</div>
      </div>
    </div>

    <!-- 用户与权限 -->
    <div v-else-if="tab === 'user'" class="card">
      <div class="card-title" style="margin-bottom:4px">团队用户</div>
      <div class="muted" style="font-size:12.5px;margin-bottom:12px">
        当前账套「{{ auth.team ? auth.team.name : '—' }}」的成员。管理员可添加/删除用户；员工只能使用业务功能，不能管理用户。
      </div>
      <table v-if="isAdmin" class="tbl">
        <thead><tr><th style="width:70px">ID</th><th>用户名</th><th style="width:110px">角色</th><th style="width:180px">创建时间</th><th style="width:120px">操作</th></tr></thead>
        <tbody>
          <tr v-for="u in users" :key="u.id">
            <td class="muted">{{ u.id }}</td>
            <td>{{ u.name }}<span v-if="auth.user && u.id === auth.user.userId" class="muted" style="margin-left:6px">（我）</span></td>
            <td>
              <span class="role-tag" :class="u.role === 'admin' ? 'admin' : 'clerk'">{{ u.role === 'admin' ? '管理员' : '员工' }}</span>
            </td>
            <td class="muted">{{ (u.createdAt || '').replace('T', ' ').slice(0, 19) || '—' }}</td>
            <td>
              <button class="btn sm danger" v-if="isAdmin && auth.user && u.id !== auth.user.userId" @click="removeUser(u)">删除</button>
              <span v-else class="muted" style="font-size:12px">—</span>
            </td>
          </tr>
          <tr v-if="userLoading"><td colspan="5"><div class="empty">加载中…</div></td></tr>
          <tr v-else-if="!users.length"><td colspan="5"><div class="empty">暂无用户</div></td></tr>
        </tbody>
      </table>
      <div class="de-add" style="margin-top:12px">
        <button v-if="isAdmin" class="btn primary" @click="openUserDialog">+ 添加用户</button>
        <button class="btn" @click="openPwdDialog">修改我的密码</button>
        <span v-if="!isAdmin" class="muted" style="font-size:12.5px">仅管理员可管理团队用户</span>
      </div>

      <template v-if="isAdmin">
        <div class="card-title" style="margin:24px 0 4px">业务员权限控制</div>
        <div class="muted" style="font-size:12.5px;margin-bottom:12px">
          开启后，普通员工（clerk）在商品档案、库存查询、库存流水、报表与工作台中均无法查看进价、成本单价、库存货值与毛利，且后端接口会直接脱敏。
        </div>
        <div class="de-grid" style="grid-template-columns:auto 1fr;align-items:center;column-gap:12px;row-gap:8px">
          <label style="font-weight:500">对员工隐藏成本与毛利</label>
          <div><el-switch v-model="permissions.hideCostForClerk" :disabled="permBusy" @change="savePermissions"/></div>
        </div>
      </template>

      <!-- 开放注册（邀请码）：系统所有者允许其他人自建独立账套 -->
      <template v-if="isOwner">
        <div class="card-title" style="margin:24px 0 4px">开放注册（邀请码）</div>
        <div class="muted" style="font-size:12.5px;margin-bottom:12px">
          开启后，登录页「创建账套」将开放：对方凭你的邀请码即可自建一个<b>完全独立的新账套</b>（数据互不相通）。
          适合把服务暴露到公网（内网穿透）后给朋友用；不开启时外人无法注册。
        </div>
        <div class="de-grid" style="grid-template-columns:auto 1fr;align-items:center;column-gap:12px;row-gap:8px">
          <label style="font-weight:500">开放注册</label>
          <div><el-switch v-model="regConf.enabled" @change="regConf.enabled ? null : saveRegConf()"/></div>
          <label style="font-weight:500">邀请码</label>
          <div style="display:flex;gap:8px;max-width:420px">
            <input v-model="regConf.inviteCode" class="finp" style="flex:1;text-transform:none"
                   :placeholder="regConf.hasInviteCode ? '已设置，留空保持不变，输入新码可更换' : '6-32 位（字母/数字/短横线）'" maxlength="32" :disabled="!regConf.enabled"/>
            <button class="btn primary" :disabled="regBusy || !regConf.enabled" @click="saveRegConf">{{ regBusy ? '保存中…' : '保存' }}</button>
          </div>
        </div>
        <div class="muted" style="font-size:12px;margin-top:6px">
          邀请码状态：<b>{{ regConf.hasInviteCode ? '已设置' : '未设置' }}</b>；出于安全考虑，页面不再显示原邀请码。
          关闭注册会立即生效并清除已保存的邀请码；再次开启需重新设置邀请码。仅系统所有者（首个账套）可管理此项。
        </div>
      </template>
    </div>

    <!-- 数据备份与恢复 -->
    <div v-else-if="tab === 'backup'" class="card">
      <div class="card-title" style="margin-bottom:4px">数据备份</div>
      <div class="muted" style="font-size:12.5px;margin-bottom:12px">
        全部业务数据存放在一个 SQLite 文件里（<span class="billno">{{ backupDir || '数据目录' }}</span>）。
        备份是整个数据库的完整快照，建议每次重要操作后或每周固定备份一次，并定期把备份文件复制到 U 盘/网盘等机器之外的位置。
      </div>
      <div class="de-add" style="padding:0 0 12px">
        <button class="btn primary" :disabled="backupBusy" @click="createBackup">{{ backupBusy ? '处理中…' : '⬇ 立即备份' }}</button>
        <button class="btn" @click="loadBackups">刷新</button>
        <span class="muted" style="font-size:12.5px">恢复会让服务重启一次（约几秒），重启完成前请勿操作。</span>
        <button v-if="restoreFailed" class="btn" @click="retryRestore">再次尝试</button>
      </div>
      <div v-if="autoBackup" class="muted" style="font-size:12px;margin-bottom:10px">
        内置定时备份：<b>{{ autoBackup.enabled ? ('已启用（每 ' + autoBackup.intervalHours + ' 小时自动执行一次）') : '已关闭' }}</b>
        <template v-if="autoBackup.lastRunAt"> · 最近执行：{{ autoBackup.lastRunAt.replace('T', ' ').slice(0, 19) }}</template>
        <template v-if="autoBackup.lastFile">（{{ autoBackup.lastFile }}）</template>
        <template v-if="autoBackup.lastError"> · 最近异常：{{ autoBackup.lastError }}</template>
      </div>
      <table class="tbl">
        <thead><tr><th>备份时间</th><th style="width:110px" class="r">大小</th><th style="width:250px">操作</th></tr></thead>
        <tbody>
          <tr v-for="b in backups" :key="b.file">
            <td class="nowrap">{{ fmtBackupName(b.file) }}</td>
            <td class="r muted">{{ fmtSize(b.size) }}</td>
            <td>
              <div class="row-actions">
                <button class="btn sm" @click="downloadBackup(b)">下载</button>
                <button class="btn sm" :disabled="backupBusy" @click="restoreBackup(b)">恢复到此</button>
                <button class="btn sm danger" @click="deleteBackup(b)">删除</button>
              </div>
            </td>
          </tr>
          <tr v-if="backupLoading"><td colspan="3"><div class="empty">加载中…</div></td></tr>
          <tr v-else-if="!backups.length"><td colspan="3"><div class="empty">还没有备份，点上方「立即备份」创建第一份</div></td></tr>
        </tbody>
      </table>
      <div class="muted" style="font-size:12px;margin-top:10px">
        「下载」把备份文件存到你想放的地方（建议同时保存到本机以外）；「恢复到此」用所选备份覆盖当前全部数据，不可撤销。
      </div>
    </div>

    <!-- 操作审计日志 -->
    <div v-else-if="tab === 'audit'" class="card">
      <div class="card-title" style="margin-bottom:4px">操作审计日志</div>
      <div class="muted" style="font-size:12.5px;margin-bottom:12px">
        记录登录认证、单据过账/作废、资金收付、权限变更、设置与数据备份等关键操作，支持按操作类型与关键词检索。
      </div>
      <div class="filterbar" style="border:none;padding:0 0 12px">
        <input class="finp" v-model="auditAction" placeholder="操作类型（如 doc.audit）" style="width:180px" @keyup.enter="loadAuditLogs(1)"/>
        <input class="finp" v-model="auditKw" placeholder="搜索操作人 / 实体 ID / 详情" style="width:220px" @keyup.enter="loadAuditLogs(1)"/>
        <button class="btn primary" :disabled="auditLoading" @click="loadAuditLogs(1)">查询</button>
      </div>
      <table class="tbl">
        <thead>
          <tr>
            <th style="width:160px">时间</th>
            <th style="width:110px">操作人</th>
            <th style="width:140px">动作</th>
            <th style="width:110px">对象</th>
            <th>详情</th>
            <th style="width:130px">来源 IP</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="log in auditLogs" :key="log.id">
            <td class="muted nowrap">{{ log.createdAt }}</td>
            <td>{{ log.username || '—' }}</td>
            <td><span class="billno">{{ log.action }}</span></td>
            <td class="muted">{{ log.entityType }}{{ log.entityId ? ' #' + log.entityId : '' }}</td>
            <td><div class="audit-detail" :title="log.detail || ''">{{ log.detail || '—' }}</div></td>
            <td class="muted nowrap">{{ log.ip || '—' }}</td>
          </tr>
          <tr v-if="auditLoading"><td colspan="6"><div class="empty">加载中…</div></td></tr>
          <tr v-else-if="!auditLogs.length"><td colspan="6"><div class="empty">暂无符合条件的审计日志</div></td></tr>
        </tbody>
      </table>
      <div class="pager" style="margin-top:12px">
        <span class="muted">共 {{ auditTotal }} 条记录（第 {{ auditPage }} 页）</span>
        <span class="fb-gap"></span>
        <button class="btn sm" :disabled="auditLoading || auditPage <= 1" @click="loadAuditLogs(auditPage - 1)">上一页</button>
        <button class="btn sm" :disabled="auditLoading || auditPage * 20 >= auditTotal" @click="loadAuditLogs(auditPage + 1)">下一页</button>
      </div>
    </div>

    <!-- 添加用户弹窗 -->
    <el-dialog v-model="userDialog" title="添加用户" width="420px" append-to-body>
      <div class="de-grid" style="grid-template-columns:1fr">
        <div class="fi"><label>用户名</label><div class="fc"><input v-model="userForm.username" placeholder="至少 2 个字符" maxlength="30" autocomplete="off"/></div></div>
        <div class="fi"><label>初始密码</label><div class="fc"><input v-model="userForm.password" type="password" placeholder="至少 8 位" maxlength="40" autocomplete="new-password"/></div></div>
        <div class="fi"><label>角色</label><div class="fc">
          <el-select v-model="userForm.role" style="width:100%">
            <el-option value="clerk" label="员工（仅业务操作）"/>
            <el-option value="admin" label="管理员（含用户管理）"/>
          </el-select>
        </div></div>
      </div>
      <template #footer>
        <button class="btn" @click="userDialog = false">取消</button>
        <button class="btn primary" :disabled="userBusy" @click="saveUser">{{ userBusy ? '保存中…' : '确定添加' }}</button>
      </template>
    </el-dialog>

    <!-- 修改密码弹窗 -->
    <el-dialog v-model="pwdDialog" title="修改我的密码" width="420px" append-to-body>
      <div class="de-grid" style="grid-template-columns:1fr">
        <div class="fi"><label>原密码</label><div class="fc"><input v-model="pwdForm.oldPassword" type="password" maxlength="40"/></div></div>
        <div class="fi"><label>新密码</label><div class="fc"><input v-model="pwdForm.newPassword" type="password" placeholder="至少 8 位" maxlength="40"/></div></div>
        <div class="fi"><label>确认新密码</label><div class="fc"><input v-model="pwdForm.newPassword2" type="password" maxlength="40"/></div></div>
      </div>
      <template #footer>
        <button class="btn" @click="pwdDialog = false">取消</button>
        <button class="btn primary" :disabled="userBusy" @click="savePassword">{{ userBusy ? '保存中…' : '确定修改' }}</button>
      </template>
    </el-dialog>
  </div>`,
};
