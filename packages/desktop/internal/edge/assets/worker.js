// ../edge-relay/cf-worker-relay/dashboard.html
var dashboard_default = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="robots" content="noindex, nofollow">
<title>MobiHop \xB7 \u4E91\u76D1\u6D4B\u53F0</title>
<style>
  :root {
    --bg: #07111b;
    --bg-elev: #0b1a28;
    --bg-soft: #0e2132;
    --panel: rgba(12, 30, 46, .82);
    --panel-solid: #0d2234;
    --line: rgba(109, 180, 214, .16);
    --line-strong: rgba(109, 180, 214, .32);
    --text: #e6f5ff;
    --muted: #8da9bd;
    --faint: #5d7689;
    --cyan: #27d3f5;
    --cyan-soft: rgba(39, 211, 245, .14);
    --green: #38e0a5;
    --green-soft: rgba(56, 224, 165, .14);
    --amber: #ffc857;
    --amber-soft: rgba(255, 200, 87, .14);
    --red: #ff6b7d;
    --red-soft: rgba(255, 107, 125, .14);
    --violet: #9f8cff;
    --radius: 16px;
    --radius-sm: 10px;
    --shadow: 0 18px 50px rgba(0, 0, 0, .34);
    --mono: ui-monospace, SFMono-Regular, "Cascadia Code", Consolas, monospace;
    --sans: "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
  }
  html[data-theme="light"] {
    --bg: #eef6fa;
    --bg-elev: #ffffff;
    --bg-soft: #e4f0f6;
    --panel: rgba(255, 255, 255, .88);
    --panel-solid: #ffffff;
    --line: rgba(18, 81, 110, .12);
    --line-strong: rgba(18, 81, 110, .24);
    --text: #0b2638;
    --muted: #4e7085;
    --faint: #7693a6;
    --cyan: #047e9b;
    --cyan-soft: rgba(4, 126, 155, .1);
    --green: #087a55;
    --green-soft: rgba(8, 122, 85, .1);
    --amber: #926000;
    --amber-soft: rgba(146, 96, 0, .12);
    --red: #b4233b;
    --red-soft: rgba(180, 35, 59, .1);
    --violet: #5a45c4;
    --shadow: 0 18px 50px rgba(28, 82, 104, .12);
  }
  * { box-sizing: border-box; }
  html, body { min-height: 100%; }
  body {
    margin: 0;
    background:
      radial-gradient(1200px 700px at 8% -10%, rgba(39, 211, 245, .13), transparent 60%),
      radial-gradient(900px 600px at 100% 0%, rgba(159, 140, 255, .1), transparent 55%),
      var(--bg);
    color: var(--text);
    font: 14px/1.55 var(--sans);
    -webkit-font-smoothing: antialiased;
  }
  button, input, select { font: inherit; }
  button { cursor: pointer; }
  a { color: var(--cyan); }
  .hidden { display: none !important; }
  .skip {
    position: fixed; left: 12px; top: -80px; z-index: 100;
    padding: 10px 14px; border-radius: 8px; background: var(--cyan); color: #041017;
  }
  .skip:focus { top: 12px; }

  /* ---------- \u767B\u5F55 / \u521D\u59CB\u5316 ---------- */
  .auth-wrap {
    min-height: 100vh; display: grid; place-items: center; padding: 24px;
  }
  .auth-shell {
    width: min(980px, 100%); display: grid; grid-template-columns: 1.08fr .92fr;
    border: 1px solid var(--line); border-radius: 24px; overflow: hidden;
    background: var(--panel); box-shadow: var(--shadow); backdrop-filter: blur(18px);
  }
  .auth-brand {
    padding: 46px 44px; display: flex; flex-direction: column; justify-content: space-between;
    background:
      linear-gradient(160deg, rgba(39, 211, 245, .14), rgba(39, 211, 245, .02) 45%, rgba(159, 140, 255, .1)),
      var(--bg-elev);
    border-right: 1px solid var(--line);
  }
  .brand-mark { display: flex; align-items: center; gap: 12px; font-weight: 750; letter-spacing: .3px; }
  .brand-mark .brand-glyph { width: 42px; height: 42px; flex: none; }
  .brand-mark .brand-glyph-band { stroke: url(#mh-edge-mark); }
  html[data-theme="light"] .brand-mark .brand-glyph-band { stroke: url(#mh-edge-mark-light); }
  .brand-mark .brand-wordmark { display: block; height: 38px; width: auto; color: var(--text); }
  .brand-mark small { display: block; color: var(--muted); font-size: 11px; font-weight: 500; letter-spacing: 1.4px; }
  .auth-brand h1 { margin: 44px 0 14px; font-size: clamp(25px, 3.2vw, 36px); line-height: 1.2; letter-spacing: -.6px; }
  .auth-brand p { color: var(--muted); max-width: 36ch; margin: 0; }
  .auth-points { margin-top: 30px; display: grid; gap: 10px; color: var(--muted); font-size: 13px; }
  .auth-points span { display: flex; gap: 9px; align-items: center; }
  .auth-points i { width: 7px; height: 7px; border-radius: 50%; background: var(--green); box-shadow: 0 0 0 4px var(--green-soft); }
  .auth-form { padding: 46px 40px; display: flex; flex-direction: column; justify-content: center; }
  .auth-form h2 { margin: 0 0 6px; font-size: 23px; letter-spacing: -.3px; }
  .auth-form .sub { color: var(--muted); margin: 0 0 24px; font-size: 13px; }
  .field { display: grid; gap: 7px; margin-bottom: 15px; }
  .field label { font-size: 12px; color: var(--muted); letter-spacing: .3px; }
  .input {
    width: 100%; padding: 11px 13px; color: var(--text); background: var(--bg);
    border: 1px solid var(--line-strong); border-radius: 10px; outline: none;
    transition: border-color .16s, box-shadow .16s;
  }
  .input:focus { border-color: var(--cyan); box-shadow: 0 0 0 3px var(--cyan-soft); }
  .input::placeholder { color: var(--faint); }
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 8px;
    min-height: 38px; padding: 8px 14px; border-radius: 10px; border: 1px solid var(--line-strong);
    color: var(--text); background: var(--bg-soft); white-space: nowrap;
    transition: transform .12s, border-color .16s, background .16s;
  }
  .btn:hover { border-color: var(--cyan); transform: translateY(-1px); }
  .btn:active { transform: translateY(0); }
  .btn:disabled { opacity: .55; cursor: not-allowed; transform: none; }
  .btn-primary { background: var(--cyan); border-color: transparent; color: #03131a; font-weight: 700; }
  .btn-primary:hover { background: #5ce1fb; }
  .btn-danger { color: var(--red); border-color: var(--red-soft); background: var(--red-soft); }
  .btn-ghost { background: transparent; }
  .btn-block { width: 100%; min-height: 43px; margin-top: 6px; }
  .auth-message { min-height: 20px; margin: 12px 0 0; color: var(--red); font-size: 13px; }
  .auth-foot { margin-top: 22px; color: var(--faint); font-size: 11px; line-height: 1.7; }
  .auth-foot code { font-family: var(--mono); color: var(--muted); }

  /* ---------- \u5E94\u7528\u6846\u67B6 ---------- */
  .app { max-width: 1440px; margin: 0 auto; padding: 0 22px 42px; }
  .topbar {
    position: sticky; top: 0; z-index: 20; display: flex; align-items: center; gap: 18px;
    min-height: 66px; margin: 0 -22px 24px; padding: 0 22px;
    background: color-mix(in srgb, var(--bg) 82%, transparent);
    border-bottom: 1px solid var(--line); backdrop-filter: blur(18px);
  }
  .topbar .brand-mark { margin-right: auto; }
  .topbar .brand-mark .brand-glyph { width: 34px; height: 34px; }
  .topbar .brand-mark .brand-wordmark { height: 31px; }
  .topbar .brand-mark small { letter-spacing: 1.1px; }
  .top-actions { display: flex; align-items: center; gap: 8px; }
  .icon-btn {
    width: 36px; height: 36px; display: grid; place-items: center; border-radius: 10px;
    border: 1px solid transparent; color: var(--muted); background: transparent;
  }
  .icon-btn:hover { color: var(--text); border-color: var(--line); background: var(--bg-soft); }
  .clock { color: var(--muted); font: 12px var(--mono); white-space: nowrap; }
  .avatar {
    width: 32px; height: 32px; border-radius: 50%; display: grid; place-items: center;
    background: var(--cyan-soft); color: var(--cyan); border: 1px solid var(--line-strong); font-weight: 700; font-size: 12px;
  }
  .menu-wrap { position: relative; }
  .menu {
    position: absolute; right: 0; top: 44px; min-width: 180px; padding: 6px;
    background: var(--panel-solid); border: 1px solid var(--line-strong); border-radius: 12px;
    box-shadow: var(--shadow); z-index: 30;
  }
  .menu button {
    width: 100%; text-align: left; border: 0; background: transparent; color: var(--text);
    padding: 9px 11px; border-radius: 8px;
  }
  .menu button:hover { background: var(--bg-soft); }

  .hero {
    display: grid; grid-template-columns: minmax(0, 1.45fr) minmax(280px, .55fr);
    gap: 16px; margin-bottom: 16px;
  }
  .card {
    background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius);
    box-shadow: 0 10px 34px rgba(0, 0, 0, .12); backdrop-filter: blur(14px);
  }
  .hero-main { position: relative; overflow: hidden; padding: 24px; display: flex; gap: 24px; align-items: center; }
  .hero-main::after {
    content: ""; position: absolute; width: 320px; height: 320px; right: -120px; top: -160px;
    border-radius: 50%; background: radial-gradient(circle, var(--cyan-soft), transparent 68%);
    pointer-events: none;
  }
  .health-ring { width: 148px; height: 148px; flex: 0 0 auto; position: relative; }
  .health-ring svg { transform: rotate(-90deg); overflow: visible; }
  .health-ring .ring-label { position: absolute; inset: 0; display: grid; place-content: center; text-align: center; }
  .health-ring .ring-label b { font: 750 27px/1.1 var(--mono); letter-spacing: -1px; }
  .health-ring .ring-label span { color: var(--muted); font-size: 11px; margin-top: 4px; }
  .hero-copy { min-width: 0; position: relative; z-index: 1; }
  .eyebrow { color: var(--cyan); font: 700 11px var(--mono); letter-spacing: 1.5px; text-transform: uppercase; }
  .hero-copy h1 { margin: 7px 0 7px; font-size: clamp(23px, 3vw, 32px); letter-spacing: -.7px; line-height: 1.18; }
  .hero-copy p { margin: 0; color: var(--muted); max-width: 60ch; }
  .hero-meta { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 5px 9px; border-radius: 999px;
    background: var(--bg-soft); color: var(--muted); border: 1px solid var(--line); font: 11px var(--mono);
  }
  .pill.good { color: var(--green); background: var(--green-soft); border-color: transparent; }
  .pill.warn { color: var(--amber); background: var(--amber-soft); border-color: transparent; }
  .pill.bad { color: var(--red); background: var(--red-soft); border-color: transparent; }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .sidebar-stats { padding: 20px; display: grid; gap: 14px; align-content: center; }
  .stat-line { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
  .stat-line span { color: var(--muted); font-size: 12px; }
  .stat-line b { font: 700 17px var(--mono); }

  .kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
  .kpi { padding: 17px 18px; min-height: 104px; position: relative; overflow: hidden; }
  .kpi .kpi-label { color: var(--muted); font-size: 12px; display: flex; align-items: center; gap: 7px; }
  .kpi .kpi-value { margin-top: 10px; font: 750 26px/1.1 var(--mono); letter-spacing: -1px; }
  .kpi .kpi-value small { font: 500 11px var(--sans); color: var(--muted); letter-spacing: 0; margin-left: 5px; }
  .kpi .kpi-sub { margin-top: 7px; color: var(--faint); font-size: 11px; }
  .kpi .spark { position: absolute; right: 12px; bottom: 10px; width: 64px; height: 28px; opacity: .6; }
  .kpi-icon { width: 20px; height: 20px; display: grid; place-items: center; color: var(--cyan); }

  .grid-main { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(300px, .5fr); gap: 16px; margin-bottom: 16px; }
  .card-head { padding: 17px 19px 0; display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  .card-head h2 { margin: 0; font-size: 14px; letter-spacing: .1px; }
  .card-head p { margin: 3px 0 0; color: var(--faint); font-size: 11px; }
  .card-body { padding: 16px 19px 19px; }
  .segmented { display: flex; gap: 3px; padding: 3px; border-radius: 9px; background: var(--bg); border: 1px solid var(--line); }
  .segmented button { border: 0; background: transparent; color: var(--muted); padding: 4px 8px; border-radius: 6px; font: 11px var(--mono); }
  .segmented button[aria-pressed="true"] { background: var(--cyan-soft); color: var(--cyan); }
  .chart-wrap { min-height: 240px; position: relative; }
  .chart-wrap svg { display: block; width: 100%; height: 240px; overflow: visible; }
  .chart-empty { position: absolute; inset: 0; display: grid; place-items: center; color: var(--faint); font-size: 12px; }
  .chart-legend { display: flex; gap: 14px; flex-wrap: wrap; margin-top: 8px; color: var(--muted); font-size: 11px; }
  .chart-legend i { width: 8px; height: 8px; border-radius: 2px; display: inline-block; margin-right: 5px; }

  .path-body { display: grid; grid-template-columns: 126px 1fr; gap: 18px; align-items: center; }
  .donut { width: 126px; height: 126px; border-radius: 50%; position: relative; background: var(--bg-soft); }
  .donut::after { content: ""; position: absolute; inset: 21px; border-radius: 50%; background: var(--panel-solid); }
  .donut-center { position: absolute; inset: 0; display: grid; place-content: center; text-align: center; z-index: 1; }
  .donut-center b { font: 750 20px var(--mono); }
  .donut-center span { color: var(--muted); font-size: 10px; }
  .legend { display: grid; gap: 9px; min-width: 0; }
  .legend-row { display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 12px; }
  .legend-row .swatch { width: 8px; height: 8px; border-radius: 2px; flex: 0 0 auto; }
  .legend-row b { margin-left: auto; color: var(--text); font: 600 12px var(--mono); }
  .versions { margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--line); display: grid; gap: 8px; }
  .version-row { display: flex; align-items: center; gap: 8px; font: 11px var(--mono); color: var(--muted); }
  .version-row .bar { height: 4px; border-radius: 99px; background: var(--cyan); min-width: 3px; opacity: .7; }
  .version-row span:last-child { margin-left: auto; color: var(--text); }

  .table-card { overflow: hidden; }
  .table-toolbar { padding: 15px 18px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; border-bottom: 1px solid var(--line); }
  .table-toolbar .search { position: relative; flex: 1 1 220px; }
  .table-toolbar .search .input { padding-left: 34px; }
  .table-toolbar .search svg { position: absolute; left: 11px; top: 10px; color: var(--faint); }
  .table-toolbar select { min-height: 37px; padding: 0 28px 0 10px; color: var(--text); background: var(--bg); border: 1px solid var(--line-strong); border-radius: 9px; }
  .table-meta { color: var(--faint); font: 11px var(--mono); margin-left: auto; }
  .table-scroll { overflow: auto; }
  table { width: 100%; border-collapse: collapse; min-width: 760px; }
  th, td { padding: 12px 14px; text-align: left; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th { color: var(--muted); font-size: 11px; font-weight: 600; letter-spacing: .4px; background: var(--panel-solid); }
  th button { border: 0; background: transparent; color: inherit; padding: 0; display: inline-flex; align-items: center; gap: 4px; }
  th button:hover { color: var(--text); }
  tbody tr { transition: background .12s; }
  tbody tr:hover { background: var(--cyan-soft); }
  td { font-size: 12px; color: var(--muted); }
  td strong, td .primary { color: var(--text); font-weight: 600; }
  .node { display: flex; align-items: center; gap: 10px; }
  .node .status-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--red); box-shadow: 0 0 0 4px var(--red-soft); flex: 0 0 auto; }
  .node .status-dot.online { background: var(--green); box-shadow: 0 0 0 4px var(--green-soft); }
  .node .node-id { font: 10px var(--mono); color: var(--faint); }
  .node .node-name { display: block; max-width: 180px; overflow: hidden; text-overflow: ellipsis; }
  .badge { display: inline-flex; align-items: center; padding: 3px 7px; border-radius: 5px; font: 10px var(--mono); letter-spacing: .2px; background: var(--bg-soft); color: var(--muted); }
  .badge.direct { color: var(--green); background: var(--green-soft); }
  .badge.relay { color: var(--amber); background: var(--amber-soft); }
  .badge.mixed { color: var(--violet); background: rgba(159, 140, 255, .12); }
  .num { font: 11px var(--mono); color: var(--text); }
  .muted { color: var(--faint); }
  .empty { padding: 54px 20px; text-align: center; color: var(--faint); }
  .empty b { display: block; color: var(--muted); margin-bottom: 4px; font-size: 13px; }
  .pagination { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 13px 18px; }
  .pagination span { color: var(--faint); font: 11px var(--mono); margin-right: auto; }
  .pagination button { min-width: 32px; min-height: 30px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--line); background: transparent; color: var(--muted); }
  .pagination button:disabled { opacity: .4; cursor: not-allowed; }
  .pagination button[aria-current="true"] { color: var(--cyan); border-color: var(--cyan); background: var(--cyan-soft); }

  /* ---------- \u62BD\u5C49 ---------- */
  .drawer-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, .48); z-index: 40; opacity: 0; pointer-events: none; transition: opacity .18s; }
  .drawer-backdrop.open { opacity: 1; pointer-events: auto; }
  .drawer {
    position: fixed; top: 0; right: 0; height: 100%; width: min(520px, 100%); z-index: 45;
    background: var(--bg-elev); border-left: 1px solid var(--line-strong); box-shadow: var(--shadow);
    transform: translateX(102%); transition: transform .22s cubic-bezier(.2,.8,.2,1);
    display: flex; flex-direction: column;
  }
  .drawer.open { transform: translateX(0); }
  .drawer-head { padding: 20px 22px; border-bottom: 1px solid var(--line); display: flex; gap: 12px; align-items: flex-start; }
  .drawer-head h2 { margin: 0; font-size: 18px; }
  .drawer-head p { margin: 3px 0 0; color: var(--faint); font: 11px var(--mono); word-break: break-all; }
  .drawer-body { padding: 18px 22px 30px; overflow: auto; }
  .detail-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .detail-item { padding: 11px 12px; border-radius: 10px; background: var(--bg-soft); border: 1px solid var(--line); }
  .detail-item span { display: block; color: var(--faint); font-size: 10px; margin-bottom: 4px; }
  .detail-item b { font: 600 13px var(--mono); word-break: break-all; }
  .drawer-section { margin-top: 20px; }
  .drawer-section h3 { font-size: 12px; color: var(--muted); margin: 0 0 9px; letter-spacing: .3px; }
  .mini-chart { height: 120px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); overflow: hidden; }
  .mini-chart svg { width: 100%; height: 100%; display: block; }
  .close-btn { margin-left: auto; flex: 0 0 auto; }

  /* ---------- \u5BF9\u8BDD\u6846 / \u63D0\u793A ---------- */
  dialog {
    border: 1px solid var(--line-strong); border-radius: 16px; padding: 0; color: var(--text);
    background: var(--bg-elev); box-shadow: var(--shadow); width: min(420px, calc(100% - 32px));
  }
  dialog::backdrop { background: rgba(0, 0, 0, .55); backdrop-filter: blur(3px); }
  .dialog-body { padding: 22px; }
  .dialog-body h2 { margin: 0 0 4px; font-size: 17px; }
  .dialog-body p { color: var(--muted); margin: 0 0 18px; font-size: 12px; }
  .dialog-actions { display: flex; justify-content: flex-end; gap: 9px; margin-top: 18px; }
  .toasts { position: fixed; right: 18px; bottom: 18px; z-index: 80; display: grid; gap: 8px; width: min(340px, calc(100% - 36px)); }
  .toast { padding: 11px 13px; border-radius: 10px; background: var(--panel-solid); border: 1px solid var(--line-strong); box-shadow: var(--shadow); color: var(--text); font-size: 12px; }
  .toast.good { border-color: var(--green); }
  .toast.bad { border-color: var(--red); }

  @media (max-width: 980px) {
    .auth-shell { grid-template-columns: 1fr; }
    .auth-brand { padding: 28px; border-right: 0; border-bottom: 1px solid var(--line); }
    .auth-brand h1 { margin-top: 22px; }
    .auth-points { display: none; }
    .auth-form { padding: 28px; }
    .hero { grid-template-columns: 1fr; }
    .sidebar-stats { grid-template-columns: repeat(2, 1fr); }
    .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .grid-main { grid-template-columns: 1fr; }
  }
  @media (max-width: 640px) {
    .app { padding: 0 12px 28px; }
    .topbar { margin: 0 -12px 14px; padding: 0 12px; min-height: 58px; }
    .topbar .clock { display: none; }
    /* \u89E6\u63A7\u76EE\u6807 \u2265 40px\uFF1A\u9876\u680F\u56FE\u6807\u6309\u94AE\u3001\u65F6\u95F4\u8303\u56F4\u5206\u6BB5\u5668\u3001\u7B5B\u9009\u4E0B\u62C9 */
    .icon-btn { width: 40px; height: 40px; }
    .segmented { padding: 4px; }
    .segmented button { padding: 0 10px; min-height: 40px; }
    .table-toolbar select { min-height: 40px; }
    .table-toolbar .btn { min-height: 40px; }
    .pagination button { min-width: 40px; min-height: 40px; }
    .btn { min-height: 40px; }
    .close-btn { min-width: 40px; min-height: 40px; }
    .hero-main { padding: 18px; gap: 16px; flex-direction: column; align-items: flex-start; }
    .health-ring { width: 122px; height: 122px; align-self: center; }
    .kpis { gap: 8px; }
    .kpi { padding: 14px; min-height: 92px; }
    .kpi .kpi-value { font-size: 21px; }
    .table-toolbar { padding: 12px; }
    .table-toolbar .search { flex-basis: 100%; }
    .table-toolbar .table-meta { display: none; }
    .detail-grid { grid-template-columns: 1fr; }
    .sidebar-stats { grid-template-columns: 1fr; gap: 9px; padding: 16px 18px; }
    .stat-line span { white-space: nowrap; }
    .stat-line b { white-space: nowrap; }
    /* \u8868\u683C\u7A84\u5C4F\u8F6C\u5361\u7247\uFF1A\u4E0D\u518D\u4F9D\u8D56\u6A2A\u5411\u6EDA\u52A8 */
    .table-scroll { overflow: visible; }
    table { min-width: 0; }
    thead { display: none; }
    tbody tr { display: grid; grid-template-columns: 1fr auto; gap: 6px 10px; padding: 12px 14px; border-bottom: 1px solid var(--line); }
    tbody td { display: block; padding: 0; border: 0; white-space: normal; }
    tbody td[data-label]::before {
      content: attr(data-label) " ";
      color: var(--faint); font: 11px var(--mono);
    }
    tbody td:first-child { grid-column: 1 / -1; }
    tbody td:last-child { grid-column: 1 / -1; }
  }
  @media (prefers-reduced-motion: reduce) {
    * { scroll-behavior: auto !important; transition: none !important; animation: none !important; }
  }
</style>
</head>
<body>
<svg width="0" height="0" aria-hidden="true" focusable="false" style="position:absolute"><defs><linearGradient id="mh-edge-mark" gradientUnits="userSpaceOnUse" x1="-50" y1="-48.33" x2="50" y2="48.33"><stop offset="0" stop-color="#22d3ee"/><stop offset="0.5" stop-color="#818cf8"/><stop offset="1" stop-color="#a855f7"/></linearGradient><linearGradient id="mh-edge-mark-light" gradientUnits="userSpaceOnUse" x1="-50" y1="-48.33" x2="50" y2="48.33"><stop offset="0" stop-color="#0891b2"/><stop offset="0.5" stop-color="#4f46e5"/><stop offset="1" stop-color="#7c3aed"/></linearGradient><mask id="mh-edge-mark-gap" maskUnits="userSpaceOnUse" x="-58" y="-56.33" width="116" height="112.66"><rect x="-58" y="-56.33" width="116" height="112.66" fill="#fff"/><path d="M -18.24 -34.33 L 21.97 35.33" fill="none" stroke="#000" stroke-width="20.2" stroke-linecap="round"/></mask></defs></svg>
<a class="skip" href="#main">\u8DF3\u5230\u4E3B\u8981\u5185\u5BB9</a>

<!-- \u767B\u5F55 / \u521D\u59CB\u5316 -->
<section id="auth-view" class="auth-wrap hidden" aria-label="\u767B\u5F55">
  <div class="auth-shell">
    <div class="auth-brand">
      <div class="brand-mark">
        <svg class="brand-glyph" viewBox="0 0 128 128" aria-hidden="true" focusable="false"><g transform="translate(64 64)"><g class="brand-glyph-band" fill="none" stroke-width="15" stroke-linecap="round" stroke-linejoin="round"><path d="M 42.5 1 L 42.5 -27.83 A 13 13 0 0 0 18.24 -34.33 L -21.97 35.33 A 11 11 0 0 1 -42.5 29.83 L -42.5 1" mask="url(#mh-edge-mark-gap)"/><path d="M -42.5 1 L -42.5 -27.83 A 13 13 0 0 1 -18.24 -34.33 L 21.97 35.33 A 11 11 0 0 0 42.5 29.83 L 42.5 1"/></g></g></svg>
        <div><svg class="brand-wordmark" viewBox="-12 -118.5 532 165" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="13" stroke-linecap="round" stroke-linejoin="round"><path d="M 0 0 L 0 -100 L 42 -30 L 84 -100 L 84 0"/><path d="M 156 -35 A 28.5 28.5 0 1 1 99 -35 A 28.5 28.5 0 1 1 156 -35"/><path d="M 171 0 L 171 -100"/><path d="M 228 -35 A 28.5 28.5 0 1 1 171 -35 A 28.5 28.5 0 1 1 228 -35"/><path d="M 248 0 L 248 -70"/><path d="M 281 0 L 281 -100 M 351 0 L 351 -100 M 281 -50 L 351 -50"/><path d="M 423 -35 A 28.5 28.5 0 1 1 366 -35 A 28.5 28.5 0 1 1 423 -35"/><path d="M 438 28 L 438 -70"/><path d="M 495 -35 A 28.5 28.5 0 1 1 438 -35 A 28.5 28.5 0 1 1 495 -35"/></g><circle cx="248" cy="-91.94" r="8.06" fill="currentColor" stroke="none"/></svg><small>EDGE OBSERVABILITY</small></div>
      </div>
      <div>
        <h1>\u770B\u89C1\u6BCF\u4E00\u6761<br>\u8FB9\u7F18\u94FE\u8DEF\u7684\u547C\u5438\u3002</h1>
        <p>\u76F2\u4E2D\u7EE7\u53EA\u8F6C\u53D1\u5BC6\u6587\uFF1B\u8FD9\u91CC\u5C55\u793A\u8282\u70B9\u4E3B\u52A8\u4E0A\u62A5\u7684\u805A\u5408\u6307\u6807\uFF0C\u4E0D\u89E3\u5BC6\u3001\u4E0D\u8BB0\u5F55\u8F7D\u8377\u3002</p>
        <div class="auth-points">
          <span><i></i>\u4F1A\u8BDD Cookie \u4E0D\u843D localStorage</span>
          <span><i></i>\u4E2D\u7EE7\u96F6\u77E5\u8BC6\uFF0C\u9762\u677F\u53EA\u8BFB\u805A\u5408\u6570\u636E</span>
          <span><i></i>15 \u79D2\u8F6E\u8BE2\uFF0C\u9875\u9762\u9690\u85CF\u65F6\u81EA\u52A8\u6682\u505C</span>
        </div>
      </div>
      <div class="auth-foot">MobiHop Cloud Relay<br>\u540C\u6E90\u76D1\u6D4B\u53F0 \xB7 v2</div>
    </div>
    <div class="auth-form">
      <div id="login-pane">
        <h2>\u767B\u5F55\u76D1\u6D4B\u53F0</h2>
        <p class="sub">\u4F7F\u7528\u90E8\u7F72\u65F6\u8BBE\u7F6E\u7684\u76D1\u6D4B\u5BC6\u7801\u3002</p>
        <form id="login-form" novalidate>
          <div class="field">
            <label for="login-password">\u5BC6\u7801</label>
            <input class="input" id="login-password" name="password" type="password" autocomplete="current-password" minlength="8" maxlength="256" required autofocus>
          </div>
          <button class="btn btn-primary btn-block" type="submit">\u8FDB\u5165\u63A7\u5236\u53F0</button>
          <p id="login-message" class="auth-message" role="status" aria-live="polite"></p>
        </form>
      </div>
      <div id="setup-pane" class="hidden">
        <h2>\u521D\u59CB\u5316\u76D1\u6D4B\u53F0</h2>
        <p class="sub">\u9996\u6B21\u4F7F\u7528\u9700\u8981\u90E8\u7F72\u65F6\u751F\u6210\u7684\u521D\u59CB\u5316\u4EE4\u724C\u3002</p>
        <form id="setup-form" novalidate>
          <div class="field">
            <label for="setup-token">\u521D\u59CB\u5316\u4EE4\u724C</label>
            <input class="input" id="setup-token" name="setupToken" type="password" autocomplete="off" required>
          </div>
          <div class="field">
            <label for="setup-password">\u8BBE\u7F6E\u5BC6\u7801\uFF08\u81F3\u5C11 8 \u4F4D\uFF09</label>
            <input class="input" id="setup-password" name="password" type="password" autocomplete="new-password" minlength="8" maxlength="256" required>
          </div>
          <div class="field">
            <label for="setup-confirm">\u786E\u8BA4\u5BC6\u7801</label>
            <input class="input" id="setup-confirm" name="confirm" type="password" autocomplete="new-password" minlength="8" maxlength="256" required>
          </div>
          <button class="btn btn-primary btn-block" type="submit">\u521D\u59CB\u5316\u5E76\u767B\u5F55</button>
          <p id="setup-message" class="auth-message" role="status" aria-live="polite"></p>
        </form>
      </div>
      <p class="auth-foot">\u5BC6\u7801\u9519\u8BEF\u4F1A\u89E6\u53D1\u901F\u7387\u9650\u5236\uFF1B\u8FDE\u7EED\u5931\u8D25\u8BF7\u7B49\u5F85\u4E00\u5206\u949F\u518D\u8BD5\u3002</p>
    </div>
  </div>
</section>

<!-- \u4E3B\u63A7\u5236\u53F0 -->
<div id="app-view" class="app hidden">
  <header class="topbar">
    <div class="brand-mark">
      <svg class="brand-glyph" viewBox="0 0 128 128" aria-hidden="true" focusable="false"><g transform="translate(64 64)"><g class="brand-glyph-band" fill="none" stroke-width="15" stroke-linecap="round" stroke-linejoin="round"><path d="M 42.5 1 L 42.5 -27.83 A 13 13 0 0 0 18.24 -34.33 L -21.97 35.33 A 11 11 0 0 1 -42.5 29.83 L -42.5 1" mask="url(#mh-edge-mark-gap)"/><path d="M -42.5 1 L -42.5 -27.83 A 13 13 0 0 1 -18.24 -34.33 L 21.97 35.33 A 11 11 0 0 0 42.5 29.83 L 42.5 1"/></g></g></svg>
      <div><svg class="brand-wordmark" viewBox="-12 -118.5 532 165" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="13" stroke-linecap="round" stroke-linejoin="round"><path d="M 0 0 L 0 -100 L 42 -30 L 84 -100 L 84 0"/><path d="M 156 -35 A 28.5 28.5 0 1 1 99 -35 A 28.5 28.5 0 1 1 156 -35"/><path d="M 171 0 L 171 -100"/><path d="M 228 -35 A 28.5 28.5 0 1 1 171 -35 A 28.5 28.5 0 1 1 228 -35"/><path d="M 248 0 L 248 -70"/><path d="M 281 0 L 281 -100 M 351 0 L 351 -100 M 281 -50 L 351 -50"/><path d="M 423 -35 A 28.5 28.5 0 1 1 366 -35 A 28.5 28.5 0 1 1 423 -35"/><path d="M 438 28 L 438 -70"/><path d="M 495 -35 A 28.5 28.5 0 1 1 438 -35 A 28.5 28.5 0 1 1 495 -35"/></g><circle cx="248" cy="-91.94" r="8.06" fill="currentColor" stroke="none"/></svg><small>CLOUD RELAY / NOC</small></div>
    </div>
    <div class="top-actions">
      <span id="clock" class="clock" aria-label="\u5F53\u524D\u65F6\u95F4"></span>
      <button class="icon-btn" id="refresh-btn" type="button" title="\u7ACB\u5373\u5237\u65B0" aria-label="\u7ACB\u5373\u5237\u65B0">\u21BB</button>
      <button class="icon-btn" id="theme-btn" type="button" title="\u5207\u6362\u4E3B\u9898" aria-label="\u5207\u6362\u660E\u6697\u4E3B\u9898">\u25D0</button>
      <div class="menu-wrap">
        <button class="icon-btn" id="user-btn" type="button" title="\u8D26\u6237\u83DC\u5355" aria-label="\u8D26\u6237\u83DC\u5355" aria-expanded="false">
          <span class="avatar">MH</span>
        </button>
        <div id="user-menu" class="menu hidden" role="menu">
          <button type="button" data-action="change-password" role="menuitem">\u4FEE\u6539\u5BC6\u7801</button>
          <button type="button" data-action="logout" role="menuitem">\u9000\u51FA\u767B\u5F55</button>
        </div>
      </div>
    </div>
  </header>

  <main id="main">
    <section class="hero" aria-label="\u603B\u89C8">
      <div class="card hero-main">
        <div class="health-ring" aria-hidden="true">
          <svg viewBox="0 0 120 120" width="148" height="148">
            <circle cx="60" cy="60" r="50" fill="none" stroke="var(--line)" stroke-width="9"></circle>
            <circle id="ring-progress" cx="60" cy="60" r="50" fill="none" stroke="var(--cyan)" stroke-width="9" stroke-linecap="round" stroke-dasharray="314.159" stroke-dashoffset="314.159"></circle>
          </svg>
          <div class="ring-label"><b id="ring-value">--</b><span>\u5728\u7EBF\u7387</span></div>
        </div>
        <div class="hero-copy">
          <div class="eyebrow">LIVE \xB7 EDGE RELAY</div>
          <h1 id="hero-title">\u6B63\u5728\u8FDE\u63A5\u8FB9\u7F18\u4E2D\u7EE7\u2026</h1>
          <p id="hero-desc">\u8BFB\u53D6\u4E2D\u7EE7\u5065\u5EB7\u72B6\u6001\u4E0E\u8282\u70B9\u805A\u5408\u6307\u6807\u3002</p>
          <div class="hero-meta">
            <span class="pill" id="hero-status"><i class="dot"></i><span>\u68C0\u67E5\u4E2D</span></span>
            <span class="pill" id="hero-updated">--</span>
            <span class="pill" id="hero-range">\u8FD1 24 \u5C0F\u65F6</span>
          </div>
        </div>
      </div>
      <div class="card sidebar-stats" aria-label="\u4E2D\u7EE7\u53C2\u6570">
        <div class="stat-line"><span>\u5355\u623F\u95F4\u8FDE\u63A5\u4E0A\u9650</span><b id="stat-max-peers">--</b></div>
        <div class="stat-line"><span>\u9650\u901F\u7A97\u53E3</span><b id="stat-window">--</b></div>
        <div class="stat-line"><span>\u5B57\u8282\u9884\u7B97 / \u7A97\u53E3</span><b id="stat-bytes">--</b></div>
        <div class="stat-line"><span>\u5305\u9884\u7B97 / \u7A97\u53E3</span><b id="stat-packets">--</b></div>
        <div class="stat-line"><span>\u5931\u8054\u5224\u5B9A</span><b id="stat-stale">--</b></div>
      </div>
    </section>

    <section class="kpis" aria-label="\u5173\u952E\u6307\u6807">
      <article class="card kpi">
        <div class="kpi-label"><span class="kpi-icon">\u25C9</span>\u5728\u7EBF\u8282\u70B9</div>
        <div class="kpi-value" id="kpi-online">--<small>/ --</small></div>
        <div class="kpi-sub" id="kpi-online-sub">\u7B49\u5F85\u6570\u636E</div>
      </article>
      <article class="card kpi">
        <div class="kpi-label"><span class="kpi-icon">\u21C4</span>\u94FE\u8DEF\u5F62\u6001</div>
        <div class="kpi-value" id="kpi-paths">--</div>
        <div class="kpi-sub" id="kpi-paths-sub">\u76F4\u8FDE / \u4E2D\u7EE7</div>
      </article>
      <article class="card kpi">
        <div class="kpi-label"><span class="kpi-icon">\u25F7</span>\u5E73\u5747 RTT</div>
        <div class="kpi-value" id="kpi-rtt">--<small>ms</small></div>
        <div class="kpi-sub" id="kpi-rtt-sub">\u8282\u70B9\u4E0A\u62A5</div>
      </article>
      <article class="card kpi">
        <div class="kpi-label"><span class="kpi-icon">\u2195</span>\u7D2F\u8BA1\u6D41\u91CF</div>
        <div class="kpi-value" id="kpi-traffic">--</div>
        <div class="kpi-sub" id="kpi-traffic-sub">TX / RX</div>
      </article>
    </section>

    <section class="grid-main" aria-label="\u8D8B\u52BF\u4E0E\u5206\u5E03">
      <article class="card">
        <div class="card-head">
          <div><h2>\u5728\u7EBF\u8D8B\u52BF</h2><p>\u8BBE\u5907\u5FC3\u8DF3\u805A\u5408 \xB7 5 \u5206\u949F\u91C7\u6837</p></div>
          <div class="segmented" id="range-switch" role="group" aria-label="\u65F6\u95F4\u8303\u56F4">
            <button type="button" data-range="1h" aria-pressed="false">1H</button>
            <button type="button" data-range="6h" aria-pressed="false">6H</button>
            <button type="button" data-range="24h" aria-pressed="true">24H</button>
            <button type="button" data-range="7d" aria-pressed="false">7D</button>
          </div>
        </div>
        <div class="card-body">
          <div class="chart-wrap">
            <svg id="trend-chart" viewBox="0 0 720 240" role="img" aria-label="\u5728\u7EBF\u8282\u70B9\u8D8B\u52BF\u56FE"></svg>
            <div id="trend-empty" class="chart-empty hidden">\u8FD8\u6CA1\u6709\u5386\u53F2\u6837\u672C\uFF1B\u8282\u70B9\u4E0A\u62A5\u540E\u4F1A\u51FA\u73B0\u3002</div>
          </div>
          <div class="chart-legend">
            <span><i style="background:var(--cyan)"></i>\u5728\u7EBF\u8282\u70B9</span>
            <span><i style="background:var(--amber)"></i>\u5E73\u5747 RTT</span>
          </div>
        </div>
      </article>

      <article class="card">
        <div class="card-head"><div><h2>\u8DEF\u5F84\u5206\u5E03</h2><p>\u8282\u70B9\u81EA\u62A5\u7684\u5F53\u524D\u8DEF\u5F84</p></div></div>
        <div class="card-body">
          <div class="path-body">
            <div class="donut" id="path-donut">
              <div class="donut-center"><b id="donut-total">--</b><span>\u8282\u70B9</span></div>
            </div>
            <div class="legend" id="path-legend"></div>
          </div>
          <div class="versions">
            <div class="version-row"><span>\u7248\u672C</span><span></span><span></span></div>
            <div id="version-rows"></div>
          </div>
        </div>
      </article>
    </section>

    <section class="card table-card" aria-label="\u8282\u70B9\u5217\u8868">
      <div class="table-toolbar">
        <div class="search">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg>
          <input class="input" id="search-input" type="search" placeholder="\u641C\u7D22\u8282\u70B9\u540D\u3001ID\u3001\u865A\u62DF IP\u3001\u7248\u672C" aria-label="\u641C\u7D22\u8282\u70B9">
        </div>
        <select id="status-filter" aria-label="\u6309\u72B6\u6001\u7B5B\u9009">
          <option value="">\u5168\u90E8\u72B6\u6001</option>
          <option value="online">\u5728\u7EBF</option>
          <option value="stale">\u5931\u8054</option>
          <option value="relay">\u7ECF\u4E2D\u7EE7</option>
          <option value="direct">\u76F4\u8FDE</option>
        </select>
        <select id="path-filter" aria-label="\u6309\u8DEF\u5F84\u7B5B\u9009">
          <option value="">\u5168\u90E8\u8DEF\u5F84</option>
          <option value="direct">\u76F4\u8FDE</option>
          <option value="relay">\u4E2D\u7EE7</option>
          <option value="mixed">\u6DF7\u5408</option>
          <option value="unknown">\u672A\u77E5</option>
        </select>
        <button class="btn btn-ghost" id="export-btn" type="button">\u5BFC\u51FA CSV</button>
        <span class="table-meta" id="table-meta">--</span>
      </div>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th><button type="button" data-sort="alias">\u8282\u70B9 <span aria-hidden="true">\u2195</span></button></th>
              <th>\u8DEF\u5F84</th>
              <th><button type="button" data-sort="peers">\u5BF9\u7AEF <span aria-hidden="true">\u2195</span></button></th>
              <th><button type="button" data-sort="rtt">RTT <span aria-hidden="true">\u2195</span></button></th>
              <th><button type="button" data-sort="version">\u7248\u672C <span aria-hidden="true">\u2195</span></button></th>
              <th><button type="button" data-sort="lastSeen">\u6700\u540E\u5FC3\u8DF3 <span aria-hidden="true">\u2195</span></button></th>
              <th><span class="muted">\u64CD\u4F5C</span></th>
            </tr>
          </thead>
          <tbody id="device-rows"></tbody>
        </table>
        <div id="table-empty" class="empty hidden"><b>\u6CA1\u6709\u5339\u914D\u7684\u8282\u70B9</b>\u8C03\u6574\u7B5B\u9009\u6761\u4EF6\uFF0C\u6216\u7B49\u5F85\u8282\u70B9\u4E0A\u62A5\u5FC3\u8DF3\u3002</div>
      </div>
      <div class="pagination">
        <span id="page-meta">--</span>
        <button type="button" id="prev-page" aria-label="\u4E0A\u4E00\u9875">\u2039</button>
        <span id="page-numbers"></span>
        <button type="button" id="next-page" aria-label="\u4E0B\u4E00\u9875">\u203A</button>
      </div>
    </section>
  </main>
</div>

<div id="drawer-backdrop" class="drawer-backdrop"></div>
<aside id="device-drawer" class="drawer" aria-label="\u8282\u70B9\u8BE6\u60C5" aria-hidden="true">
  <div class="drawer-head">
    <div><h2 id="drawer-title">\u8282\u70B9\u8BE6\u60C5</h2><p id="drawer-id">--</p></div>
    <button class="btn btn-ghost close-btn" id="drawer-close" type="button" aria-label="\u5173\u95ED\u8BE6\u60C5">\u2715</button>
  </div>
  <div class="drawer-body">
    <div class="detail-grid" id="detail-grid"></div>
    <section class="drawer-section">
      <h3>\u8FD1 1 \u5C0F\u65F6 RTT</h3>
      <div class="mini-chart"><svg id="mini-chart" viewBox="0 0 460 120" role="img" aria-label="\u8282\u70B9 RTT \u8D8B\u52BF"></svg></div>
    </section>
    <section class="drawer-section">
      <h3>\u6700\u8FD1\u6837\u672C</h3>
      <div id="sample-list" class="legend"></div>
    </section>
  </div>
</aside>

<dialog id="password-dialog" aria-labelledby="password-title">
  <form id="password-form" method="dialog" novalidate>
    <div class="dialog-body">
      <h2 id="password-title">\u4FEE\u6539\u76D1\u6D4B\u5BC6\u7801</h2>
      <p>\u4FEE\u6539\u540E\u5176\u5B83\u4F1A\u8BDD\u7ACB\u5373\u5931\u6548\uFF1B\u5F53\u524D\u4F1A\u8BDD\u7EE7\u7EED\u6709\u6548\u3002</p>
      <div class="field"><label for="old-password">\u5F53\u524D\u5BC6\u7801</label><input class="input" id="old-password" name="oldPassword" type="password" autocomplete="current-password" required></div>
      <div class="field"><label for="new-password">\u65B0\u5BC6\u7801\uFF08\u81F3\u5C11 8 \u4F4D\uFF09</label><input class="input" id="new-password" name="newPassword" type="password" autocomplete="new-password" minlength="8" required></div>
      <p id="password-message" class="auth-message" role="status" aria-live="polite"></p>
      <div class="dialog-actions">
        <button class="btn btn-ghost" type="button" data-close-dialog>\u53D6\u6D88</button>
        <button class="btn btn-primary" type="submit">\u4FDD\u5B58</button>
      </div>
    </div>
  </form>
</dialog>

<div id="toasts" class="toasts" aria-live="polite" aria-atomic="false"></div>

<script nonce="__CSP_NONCE__">
(() => {
  "use strict";

  const DEFAULT_API = location.origin;
  const API = DEFAULT_API.replace(/\\/$/, "");
  const REFRESH_MS = 15000;
  const STALE_MS = 90000;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const state = {
    overview: null,
    devices: [],
    total: 0,
    page: 1,
    pageSize: 25,
    q: "",
    status: "",
    path: "",
    sort: "lastSeen",
    order: "desc",
    range: "24h",
    timer: null,
    inFlight: false,
    setupRequired: false,
    selected: null,
  };

  function cookie(name) {
    const entry = document.cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(name + "="));
    return entry ? decodeURIComponent(entry.slice(name.length + 1)) : "";
  }

  function encode(value) {
    return encodeURIComponent(String(value));
  }

  async function api(path, options = {}) {
    const headers = Object.assign({ Accept: "application/json" }, options.headers || {});
    const method = (options.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      headers["X-CSRF-Token"] = cookie("mh_csrf");
    }
    if (options.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    const response = await fetch(API + path, Object.assign({}, options, {
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store",
    }));
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (response.status === 401) {
      stopPolling();
      showAuth("login");
      throw new Error("\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55");
    }
    if (!response.ok) {
      const message = data && (data.message || data.code) ? (data.message || data.code) : "HTTP " + response.status;
      throw new Error(message);
    }
    return data;
  }

  function stopPolling() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
  }

  function startPolling() {
    stopPolling();
    state.timer = setInterval(() => {
      if (!document.hidden) loadDashboard({ silent: true });
    }, REFRESH_MS);
  }

  function toast(message, kind) {
    const node = document.createElement("div");
    node.className = "toast" + (kind ? " " + kind : "");
    node.textContent = message;
    $("#toasts").appendChild(node);
    setTimeout(() => { node.remove(); }, 4200);
  }

  function setText(selector, value) {
    const node = $(selector);
    if (node) node.textContent = value == null ? "--" : String(value);
  }

  // \u6570\u503C KPI \u7684 <small> \u5355\u4F4D\u5FC5\u987B\u4FDD\u7559\uFF1A\u76F4\u63A5 setText \u4F1A\u628A\u5355\u4F4D\u8282\u70B9\u4E00\u8D77\u66FF\u6362\u6389\u3002
  function setKpi(selector, value, suffix) {
    const node = $(selector);
    if (!node) return;
    node.textContent = value == null ? "--" : String(value);
    if (suffix) node.appendChild(el("small", "", suffix));
  }

  function formatBytes(value) {
    const n = Number(value || 0);
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let index = 0;
    let current = n;
    while (current >= 1024 && index < units.length - 1) { current /= 1024; index += 1; }
    return current.toFixed(current >= 100 || index === 0 ? 0 : current >= 10 ? 1 : 2) + " " + units[index];
  }

  function formatRelative(ms) {
    if (!ms) return "\u4ECE\u672A";
    const delta = Math.max(0, Date.now() - Number(ms));
    if (delta < 5000) return "\u521A\u521A";
    if (delta < 60000) return Math.floor(delta / 1000) + " \u79D2\u524D";
    if (delta < 3600000) return Math.floor(delta / 60000) + " \u5206\u949F\u524D";
    if (delta < 86400000) return Math.floor(delta / 3600000) + " \u5C0F\u65F6\u524D";
    return Math.floor(delta / 86400000) + " \u5929\u524D";
  }

  function formatDuration(seconds) {
    const n = Number(seconds || 0);
    if (n < 60) return n + "s";
    if (n < 3600) return Math.floor(n / 60) + "m";
    if (n < 86400) return Math.floor(n / 3600) + "h " + Math.floor((n % 3600) / 60) + "m";
    return Math.floor(n / 86400) + "d";
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, String(value));
    return node;
  }

  // ---------- \u9274\u6743\u89C6\u56FE ----------

  function showAuth(mode) {
    $("#app-view").classList.add("hidden");
    $("#auth-view").classList.remove("hidden");
    const setup = mode === "setup";
    $("#login-pane").classList.toggle("hidden", setup);
    $("#setup-pane").classList.toggle("hidden", !setup);
    setTimeout(() => {
      const input = setup ? $("#setup-token") : $("#login-password");
      if (input) input.focus();
    }, 20);
  }

  async function boot() {
    try {
      const status = await api("/auth/status");
      state.setupRequired = !!status.setupRequired;
      if (status.setupRequired) {
        showAuth("setup");
        return;
      }
      if (!status.authenticated) {
        showAuth("login");
        return;
      }
      await loadDashboard({ silent: false });
      showApp();
    } catch (error) {
      if (String(error.message || "").includes("\u767B\u5F55\u5DF2\u5931\u6548")) return;
      showAuth("login");
      setText("#login-message", "\u65E0\u6CD5\u8FDE\u63A5\u76D1\u6D4B\u53F0\uFF1A" + (error.message || error));
    }
  }

  function showApp() {
    $("#auth-view").classList.add("hidden");
    $("#app-view").classList.remove("hidden");
    startPolling();
    updateClock();
    setInterval(updateClock, 1000);
  }

  async function login(password) {
    const data = await api("/auth/login", { method: "POST", body: JSON.stringify({ password }) });
    if (data && data.csrfToken) {
      // \u670D\u52A1\u7AEF\u5DF2 Set-Cookie\uFF1B\u8FD9\u91CC\u53EA\u786E\u8BA4\u6D4F\u89C8\u5668\u53EF\u8BFB CSRF\u3002
    }
    await loadDashboard({ silent: false });
    showApp();
  }

  $("#login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const password = $("#login-password").value;
    if (password.length < 8) { setText("#login-message", "\u8BF7\u8F93\u5165\u81F3\u5C11 8 \u4F4D\u5BC6\u7801"); return; }
    setText("#login-message", "\u6B63\u5728\u9A8C\u8BC1\u2026");
    try {
      await login(password);
      setText("#login-message", "");
    } catch (error) {
      setText("#login-message", error.message || "\u767B\u5F55\u5931\u8D25");
    }
  });

  $("#setup-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const token = $("#setup-token").value.trim();
    const password = $("#setup-password").value;
    const confirm = $("#setup-confirm").value;
    if (token.length < 8) { setText("#setup-message", "\u8BF7\u8F93\u5165\u90E8\u7F72\u65F6\u751F\u6210\u7684\u521D\u59CB\u5316\u4EE4\u724C"); return; }
    if (password.length < 8) { setText("#setup-message", "\u5BC6\u7801\u81F3\u5C11 8 \u4F4D"); return; }
    if (password !== confirm) { setText("#setup-message", "\u4E24\u6B21\u5BC6\u7801\u4E0D\u4E00\u81F4"); return; }
    setText("#setup-message", "\u6B63\u5728\u521D\u59CB\u5316\u2026");
    try {
      await api("/auth/setup", {
        method: "POST",
        headers: { "X-Setup-Token": token },
        body: JSON.stringify({ password }),
      });
      await login(password);
      toast("\u76D1\u6D4B\u53F0\u5DF2\u521D\u59CB\u5316", "good");
    } catch (error) {
      setText("#setup-message", error.message || "\u521D\u59CB\u5316\u5931\u8D25");
    }
  });

  // ---------- \u6982\u89C8 ----------

  async function loadDashboard({ silent = false } = {}) {
    if (state.inFlight) return;
    state.inFlight = true;
    $("#refresh-btn").disabled = true;
    try {
      const query = new URLSearchParams({
        range: state.range,
        q: state.q,
        status: state.status,
        path: state.path,
        sort: state.sort,
        order: state.order,
        page: String(state.page),
        pageSize: String(state.pageSize),
      });
      const [overview, list] = await Promise.all([
        api("/api/v1/overview?range=" + encode(state.range)),
        api("/api/v1/devices?" + query.toString()),
      ]);
      state.overview = overview;
      state.devices = Array.isArray(list.devices) ? list.devices : [];
      state.total = Number(list.total || 0);
      renderOverview();
      renderTable();
      setText("#hero-updated", "\u66F4\u65B0\u4E8E " + new Date().toLocaleTimeString("zh-CN", { hour12: false }));
      if (!silent) setText("#hero-desc", "\u5DF2\u8FDE\u63A5\u8FB9\u7F18\u4E2D\u7EE7\uFF1B\u6570\u636E\u6765\u81EA\u8282\u70B9\u4E3B\u52A8\u4E0A\u62A5\u7684\u805A\u5408\u6307\u6807\u3002");
    } catch (error) {
      if (String(error.message || "").includes("\u767B\u5F55\u5DF2\u5931\u6548")) return;
      setText("#hero-title", "\u76D1\u6D4B\u53F0\u6682\u65F6\u4E0D\u53EF\u7528");
      setText("#hero-desc", error.message || "\u8BFB\u53D6\u6570\u636E\u5931\u8D25");
      const pill = $("#hero-status");
      pill.className = "pill bad";
      pill.lastElementChild.textContent = "\u8FDE\u63A5\u5931\u8D25";
      if (!silent) toast(error.message || "\u5237\u65B0\u5931\u8D25", "bad");
    } finally {
      state.inFlight = false;
      $("#refresh-btn").disabled = false;
    }
  }

  function renderOverview() {
    const data = state.overview;
    if (!data) return;
    const totals = data.totals || {};
    const total = Number(totals.total || 0);
    const online = Number(totals.online || 0);
    const ratio = total > 0 ? Math.min(1, online / total) : 0;
    const ring = $("#ring-progress");
    const circumference = 2 * Math.PI * 50;
    ring.style.strokeDashoffset = String(circumference * (1 - ratio));
    ring.style.stroke = ratio >= .8 ? "var(--green)" : ratio >= .4 ? "var(--amber)" : "var(--red)";
    setText("#ring-value", total > 0 ? Math.round(ratio * 100) + "%" : "--");
    setText("#hero-title", total === 0 ? "\u8FB9\u7F18\u4E2D\u7EE7\u5DF2\u5C31\u7EEA\uFF0C\u7B49\u5F85\u8282\u70B9" : online + " / " + total + " \u4E2A\u8282\u70B9\u5728\u7EBF");
    const pill = $("#hero-status");
    pill.className = "pill " + (online > 0 ? "good" : "warn");
    pill.lastElementChild.textContent = online > 0 ? "\u4E2D\u7EE7\u5728\u7EBF" : "\u7B49\u5F85\u4E0A\u62A5";
    setText("#hero-range", "\u8FD1 " + ({ "1h": "1 \u5C0F\u65F6", "6h": "6 \u5C0F\u65F6", "24h": "24 \u5C0F\u65F6", "7d": "7 \u5929", "30d": "30 \u5929" }[data.range] || data.range));

    setKpi("#kpi-online", online, "\\u00a0/\\u00a0" + total);
    const stale = Number(totals.stale || 0);
    setText("#kpi-online-sub", total === 0 ? "\u8FD8\u6CA1\u6709\u8282\u70B9\u4E0A\u62A5" : stale > 0 ? stale + " \u4E2A\u8282\u70B9\u5931\u8054" : "\u5168\u90E8\u8282\u70B9\u5FC3\u8DF3\u6B63\u5E38");
    setText("#kpi-paths", Number(totals.direct || 0) + " / " + Number(totals.relay || 0));
    setText("#kpi-paths-sub", "\u76F4\u8FDE / \u7ECF\u4E2D\u7EE7");
    setKpi("#kpi-rtt", totals.avgRttMs == null ? "--" : Math.round(totals.avgRttMs), "ms");
    setText("#kpi-rtt-sub", totals.p95RttMs == null ? "\u8282\u70B9\u4E0A\u62A5" : "p95 " + Math.round(totals.p95RttMs) + " ms");
    setText("#kpi-traffic", formatBytes(Number(totals.txBytes || 0) + Number(totals.rxBytes || 0)));
    setText("#kpi-traffic-sub", "TX " + formatBytes(totals.txBytes) + " / RX " + formatBytes(totals.rxBytes));

    const relay = data.relay || {};
    setText("#stat-max-peers", relay.maxPeers == null ? "--" : relay.maxPeers);
    setText("#stat-window", relay.limits && relay.limits.windowMs ? relay.limits.windowMs + " ms" : "--");
    setText("#stat-bytes", relay.limits ? formatBytes(relay.limits.maxBytes) : "--");
    setText("#stat-packets", relay.limits ? Number(relay.limits.maxPackets).toLocaleString("zh-CN") : "--");
    setText("#stat-stale", relay.staleAfterMs ? Math.round(relay.staleAfterMs / 1000) + " s" : "90 s");

    renderTrend(Array.isArray(data.series) ? data.series : []);
    renderPaths(Array.isArray(data.paths) ? data.paths : [], total);
    renderVersions(Array.isArray(data.versions) ? data.versions : []);
  }

  function renderTrend(series) {
    const svg = $("#trend-chart");
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const empty = $("#trend-empty");
    if (!series.length) { empty.classList.remove("hidden"); return; }
    empty.classList.add("hidden");
    const width = 720, height = 240, left = 44, right = 14, top = 16, bottom = 30;
    const plotW = width - left - right, plotH = height - top - bottom;
    const max = Math.max(1, ...series.map((point) => Number(point.online || 0)));
    const rttMax = Math.max(1, ...series.map((point) => Number(point.avgRttMs || 0)));
    const x = (index) => left + (series.length === 1 ? plotW / 2 : (index / (series.length - 1)) * plotW);
    const y = (value) => top + plotH - (Math.max(0, Number(value || 0)) / max) * plotH;
    for (let i = 0; i <= 4; i += 1) {
      const gy = top + (plotH / 4) * i;
      svg.appendChild(svgEl("line", { x1: left, y1: gy, x2: width - right, y2: gy, stroke: "var(--line)", "stroke-width": 1 }));
      const label = svgEl("text", { x: 6, y: gy + 3, fill: "var(--faint)", "font-size": 9, "font-family": "var(--mono)" });
      label.textContent = String(Math.round(max - (max / 4) * i));
      svg.appendChild(label);
    }
    const onlinePoints = series.map((point, index) => x(index) + "," + y(point.online)).join(" ");
    const area = svgEl("path", {
      d: "M " + x(0) + " " + (top + plotH) + " L " + series.map((point, index) => x(index) + " " + y(point.online)).join(" L ") + " L " + x(series.length - 1) + " " + (top + plotH) + " Z",
      fill: "var(--cyan-soft)",
    });
    svg.appendChild(area);
    svg.appendChild(svgEl("polyline", { points: onlinePoints, fill: "none", stroke: "var(--cyan)", "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    if (series.length > 1) {
      const rttPoints = series.map((point, index) => x(index) + "," + (top + plotH - (Number(point.avgRttMs || 0) / rttMax) * plotH * .55)).join(" ");
      svg.appendChild(svgEl("polyline", { points: rttPoints, fill: "none", stroke: "var(--amber)", "stroke-width": 1.2, "stroke-dasharray": "3 4", opacity: .75 }));
    }
    const labelCount = Math.min(5, series.length);
    for (let i = 0; i < labelCount; i += 1) {
      const index = Math.round((i / Math.max(1, labelCount - 1)) * (series.length - 1));
      const text = svgEl("text", { x: x(index), y: height - 8, fill: "var(--faint)", "font-size": 9, "text-anchor": i === 0 ? "start" : i === labelCount - 1 ? "end" : "middle" });
      text.textContent = new Date(Number(series[index].ts || 0)).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
      svg.appendChild(text);
    }
  }

  const PATH_COLORS = { direct: "var(--green)", relay: "var(--amber)", mixed: "var(--violet)", unknown: "var(--faint)" };
  const PATH_LABELS = { direct: "\u76F4\u8FDE", relay: "\u4E2D\u7EE7", mixed: "\u6DF7\u5408", unknown: "\u672A\u77E5" };

  function renderPaths(paths, total) {
    const donut = $("#path-donut");
    const legend = $("#path-legend");
    while (legend.firstChild) legend.removeChild(legend.firstChild);
    const sum = paths.reduce((acc, item) => acc + Number(item.count || 0), 0) || total;
    setText("#donut-total", sum);
    if (!paths.length || sum === 0) {
      donut.style.background = "var(--bg-soft)";
      legend.appendChild(el("span", "muted", "\u6682\u65E0\u8DEF\u5F84\u6570\u636E"));
      return;
    }
    let cursor = 0;
    const stops = [];
    for (const item of paths) {
      const count = Number(item.count || 0);
      const start = cursor;
      cursor += (count / sum) * 360;
      stops.push(PATH_COLORS[item.path] + " " + start.toFixed(2) + "deg " + cursor.toFixed(2) + "deg");
      const row = el("div", "legend-row");
      const swatch = el("i", "swatch");
      swatch.style.background = PATH_COLORS[item.path] || "var(--faint)";
      row.appendChild(swatch);
      row.appendChild(el("span", "", PATH_LABELS[item.path] || item.path || "\u672A\u77E5"));
      row.appendChild(el("b", "", count + " \xB7 " + Math.round((count / sum) * 100) + "%"));
      legend.appendChild(row);
    }
    donut.style.background = "conic-gradient(" + stops.join(",") + ")";
  }

  function renderVersions(versions) {
    const root = $("#version-rows");
    while (root.firstChild) root.removeChild(root.firstChild);
    if (!versions.length) { root.appendChild(el("div", "muted", "\u6682\u65E0\u7248\u672C\u6570\u636E")); return; }
    const max = Math.max(1, ...versions.map((item) => Number(item.count || 0)));
    for (const item of versions.slice(0, 5)) {
      const row = el("div", "version-row");
      row.appendChild(el("span", "", item.version || "unknown"));
      const bar = el("span", "bar");
      bar.style.width = Math.max(3, (Number(item.count || 0) / max) * 54) + "px";
      row.appendChild(bar);
      row.appendChild(el("span", "", item.count));
      root.appendChild(row);
    }
  }

  // ---------- \u8BBE\u5907\u8868 ----------

  function pathBadge(path) {
    const value = path || "unknown";
    return el("span", "badge " + value, PATH_LABELS[value] || value);
  }

  function renderTable() {
    const tbody = $("#device-rows");
    while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
    $("#table-empty").classList.toggle("hidden", state.devices.length > 0);
    $("#table-meta").textContent = state.total + " \u4E2A\u8282\u70B9 \xB7 \u7B2C " + state.page + " \u9875";
    for (const device of state.devices) {
      const tr = document.createElement("tr");
      const nameCell = document.createElement("td");
      const node = el("div", "node");
      const dot = el("span", "status-dot" + (device.online ? " online" : ""));
      dot.title = device.online ? "\u5728\u7EBF" : "\u5931\u8054";
      node.appendChild(dot);
      const text = el("div");
      text.appendChild(el("strong", "node-name primary", device.alias || device.nodeId));
      text.appendChild(el("span", "node-id", device.nodeId));
      node.appendChild(text);
      nameCell.appendChild(node);
      tr.appendChild(nameCell);

      const pathCell = document.createElement("td");
      pathCell.dataset.label = "\u8DEF\u5F84";
      pathCell.appendChild(pathBadge(device.pathTier));
      tr.appendChild(pathCell);

      const peersCell = document.createElement("td");
      peersCell.dataset.label = "\u5BF9\u7AEF";
      const peers = el("span", "num", String(device.totalPeers || 0));
      peers.title = "\u76F4\u8FDE " + device.directPeers + " / \u4E2D\u7EE7 " + device.relayPeers;
      peersCell.appendChild(peers);
      tr.appendChild(peersCell);

      const rttCell = document.createElement("td");
      rttCell.dataset.label = "RTT";
      rttCell.appendChild(el("span", "num", device.avgRttMs == null ? "--" : Math.round(device.avgRttMs) + " ms"));
      tr.appendChild(rttCell);

      const versionCell = document.createElement("td");
      versionCell.dataset.label = "\u7248\u672C";
      versionCell.appendChild(el("span", "muted", device.version || "\u2014"));
      tr.appendChild(versionCell);

      const seenCell = document.createElement("td");
      seenCell.dataset.label = "\u6700\u540E\u5FC3\u8DF3";
      seenCell.appendChild(el("span", "muted", formatRelative(device.lastSeenMs)));
      tr.appendChild(seenCell);

      const actionCell = document.createElement("td");
      actionCell.dataset.label = "\u64CD\u4F5C";
      const detail = el("button", "btn btn-ghost", "\u8BE6\u60C5");
      detail.type = "button";
      detail.dataset.deviceId = device.nodeId;
      detail.setAttribute("aria-label", "\u67E5\u770B " + (device.alias || device.nodeId) + " \u8BE6\u60C5");
      actionCell.appendChild(detail);
      tr.appendChild(actionCell);
      tbody.appendChild(tr);
    }
    renderPagination();
  }

  function renderPagination() {
    const pages = Math.max(1, Math.ceil(state.total / state.pageSize));
    setText("#page-meta", "\u5171 " + state.total + " \u6761 \xB7 \u6BCF\u9875 " + state.pageSize);
    $("#prev-page").disabled = state.page <= 1;
    $("#next-page").disabled = state.page >= pages;
    const root = $("#page-numbers");
    while (root.firstChild) root.removeChild(root.firstChild);
    const start = Math.max(1, state.page - 2);
    const end = Math.min(pages, start + 4);
    for (let page = start; page <= end; page += 1) {
      const button = el("button", "", String(page));
      button.type = "button";
      button.dataset.page = String(page);
      if (page === state.page) button.setAttribute("aria-current", "true");
      root.appendChild(button);
    }
  }

  // ---------- \u8BE6\u60C5 ----------

  async function openDetail(nodeId) {
    const device = state.devices.find((item) => item.nodeId === nodeId);
    if (!device) return;
    state.selected = device;
    setText("#drawer-title", device.alias || "\u672A\u547D\u540D\u8282\u70B9");
    setText("#drawer-id", device.nodeId);
    const grid = $("#detail-grid");
    while (grid.firstChild) grid.removeChild(grid.firstChild);
    const items = [
      ["\u865A\u62DF IPv4", device.virtualIpv4 || "\u2014"],
      ["\u6700\u8FD1\u51FA\u53E3 IP", device.lastIp || "\u2014"],
      ["\u8DEF\u5F84", PATH_LABELS[device.pathTier] || device.pathTier],
      ["\u4E2D\u7EE7\u8FDE\u63A5", device.relayConnected ? "\u5DF2\u8FDE\u63A5" : "\u672A\u8FDE\u63A5"],
      ["\u76F4\u8FDE\u5BF9\u7AEF", String(device.directPeers)],
      ["\u4E2D\u7EE7\u5BF9\u7AEF", String(device.relayPeers)],
      ["\u5E73\u5747 RTT", device.avgRttMs == null ? "\u2014" : Math.round(device.avgRttMs) + " ms"],
      ["p95 RTT", device.p95RttMs == null ? "\u2014" : Math.round(device.p95RttMs) + " ms"],
      ["\u53D1\u9001", formatBytes(device.txBytes)],
      ["\u63A5\u6536", formatBytes(device.rxBytes)],
      ["\u8FD0\u884C\u65F6\u957F", formatDuration(device.uptimeS)],
      ["\u9996\u6B21\u51FA\u73B0", formatRelative(device.firstSeenMs)],
    ];
    for (const [label, value] of items) {
      const item = el("div", "detail-item");
      item.appendChild(el("span", "", label));
      item.appendChild(el("b", "", value));
      grid.appendChild(item);
    }
    $("#device-drawer").classList.add("open");
    $("#device-drawer").setAttribute("aria-hidden", "false");
    $("#drawer-backdrop").classList.add("open");
    $("#drawer-close").focus();
    try {
      const data = await api("/api/v1/devices/" + encode(nodeId) + "/samples?range=1h");
      renderMiniChart(Array.isArray(data.samples) ? data.samples : []);
      renderSamples(Array.isArray(data.samples) ? data.samples : []);
    } catch (error) {
      renderMiniChart([]);
      renderSamples([]);
    }
  }

  function closeDetail() {
    $("#device-drawer").classList.remove("open");
    $("#device-drawer").setAttribute("aria-hidden", "true");
    $("#drawer-backdrop").classList.remove("open");
    state.selected = null;
  }

  function renderMiniChart(samples) {
    const svg = $("#mini-chart");
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (!samples.length) return;
    const values = samples.map((item) => Number(item.avgRttMs || 0));
    const max = Math.max(1, ...values);
    const width = 460, height = 120, pad = 10;
    const points = samples.map((item, index) => {
      const x = pad + (samples.length === 1 ? (width - pad * 2) / 2 : (index / (samples.length - 1)) * (width - pad * 2));
      const y = height - pad - (Number(item.avgRttMs || 0) / max) * (height - pad * 2);
      return x + "," + y;
    }).join(" ");
    svg.appendChild(svgEl("polyline", { points, fill: "none", stroke: "var(--cyan)", "stroke-width": 2, "stroke-linejoin": "round" }));
  }

  function renderSamples(samples) {
    const root = $("#sample-list");
    while (root.firstChild) root.removeChild(root.firstChild);
    if (!samples.length) { root.appendChild(el("div", "muted", "\u8FD8\u6CA1\u6709 1 \u5C0F\u65F6\u5185\u7684\u6837\u672C")); return; }
    for (const sample of samples.slice(-6).reverse()) {
      const row = el("div", "legend-row");
      row.appendChild(el("span", "", new Date(sample.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })));
      row.appendChild(el("b", "", sample.avgRttMs == null ? "\u2014" : Math.round(sample.avgRttMs) + " ms"));
      row.appendChild(el("span", "muted", sample.online ? "\u5728\u7EBF" : "\u5931\u8054"));
      root.appendChild(row);
    }
  }

  // ---------- \u4E8B\u4EF6 ----------

  function debounce(fn, wait) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  }

  $("#refresh-btn").addEventListener("click", () => loadDashboard({ silent: false }));
  $("#prev-page").addEventListener("click", () => { if (state.page > 1) { state.page -= 1; loadDashboard({ silent: true }); } });
  $("#next-page").addEventListener("click", () => { if (state.page < Math.ceil(state.total / state.pageSize)) { state.page += 1; loadDashboard({ silent: true }); } });
  $("#page-numbers").addEventListener("click", (event) => {
    const page = Number(event.target.closest("button")?.dataset.page || 0);
    if (page > 0) { state.page = page; loadDashboard({ silent: true }); }
  });
  $("#search-input").addEventListener("input", debounce((event) => {
    state.q = event.target.value.trim();
    state.page = 1;
    loadDashboard({ silent: true });
  }, 280));
  $("#status-filter").addEventListener("change", (event) => { state.status = event.target.value; state.page = 1; loadDashboard({ silent: true }); });
  $("#path-filter").addEventListener("change", (event) => { state.path = event.target.value; state.page = 1; loadDashboard({ silent: true }); });
  $$("th button[data-sort]").forEach((button) => button.addEventListener("click", () => {
    const key = button.dataset.sort;
    if (state.sort === key) state.order = state.order === "asc" ? "desc" : "asc";
    else { state.sort = key; state.order = key === "alias" || key === "version" ? "asc" : "desc"; }
    loadDashboard({ silent: true });
  }));
  $("#range-switch").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-range]");
    if (!button) return;
    state.range = button.dataset.range;
    $$("#range-switch button").forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
    loadDashboard({ silent: true });
  });
  $("#device-rows").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-device-id]");
    if (button) openDetail(button.dataset.deviceId);
  });
  $("#drawer-close").addEventListener("click", closeDetail);
  $("#drawer-backdrop").addEventListener("click", closeDetail);
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") { closeDetail(); $("#user-menu").classList.add("hidden"); } });

  $("#export-btn").addEventListener("click", () => {
    const header = ["node_id", "alias", "path", "online", "direct_peers", "relay_peers", "avg_rtt_ms", "p95_rtt_ms", "tx_bytes", "rx_bytes", "version", "last_seen_iso"];
    const rows = state.devices.map((device) => [
      device.nodeId, device.alias || "", device.pathTier, device.online ? "1" : "0",
      device.directPeers, device.relayPeers, device.avgRttMs == null ? "" : device.avgRttMs,
      device.p95RttMs == null ? "" : device.p95RttMs, device.txBytes, device.rxBytes,
      device.version || "", new Date(device.lastSeenMs || 0).toISOString(),
    ]);
    const csvCell = (value) => {
      let text = String(value == null ? "" : value);
      if (/^[=+\\-@]/.test(text)) text = "'" + text;
      return '"' + text.replace(/"/g, '""') + '"';
    };
    const csv = [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\\r\\n");
    const blob = new Blob([ "\\ufeff" + csv ], { type: "text/csv;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "mobihop-devices-" + new Date().toISOString().slice(0, 10) + ".csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 2000);
    toast("\u5DF2\u5BFC\u51FA\u5F53\u524D\u7B5B\u9009\u7ED3\u679C", "good");
  });

  $("#user-btn").addEventListener("click", (event) => {
    event.stopPropagation();
    const menu = $("#user-menu");
    menu.classList.toggle("hidden");
    $("#user-btn").setAttribute("aria-expanded", String(!menu.classList.contains("hidden")));
  });
  document.addEventListener("click", () => $("#user-menu").classList.add("hidden"));
  $("#user-menu").addEventListener("click", async (event) => {
    const action = event.target.closest("button")?.dataset.action;
    if (!action) return;
    $("#user-menu").classList.add("hidden");
    if (action === "logout") {
      try { await api("/auth/logout", { method: "POST" }); } catch { /* \u6E05\u7406\u672C\u5730\u89C6\u56FE */ }
      stopPolling();
      showAuth("login");
      setText("#login-message", "\u5DF2\u9000\u51FA\u767B\u5F55");
      return;
    }
    if (action === "change-password") {
      $("#password-message").textContent = "";
      $("#password-form").reset();
      $("#password-dialog").showModal();
    }
  });

  $("#password-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const oldPassword = $("#old-password").value;
    const newPassword = $("#new-password").value;
    if (newPassword.length < 8) { setText("#password-message", "\u65B0\u5BC6\u7801\u81F3\u5C11 8 \u4F4D"); return; }
    try {
      await api("/auth/change-password", { method: "POST", body: JSON.stringify({ oldPassword, newPassword }) });
      $("#password-dialog").close();
      toast("\u5BC6\u7801\u5DF2\u4FEE\u6539\uFF0C\u5176\u5B83\u4F1A\u8BDD\u5DF2\u9000\u51FA", "good");
    } catch (error) {
      setText("#password-message", error.message || "\u4FEE\u6539\u5931\u8D25");
    }
  });
  $$("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => $("#password-dialog").close()));

  $("#theme-btn").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("mh-theme", next);
    toast(next === "light" ? "\u5DF2\u5207\u6362\u5230\u6D45\u8272\u4E3B\u9898" : "\u5DF2\u5207\u6362\u5230\u6DF1\u8272\u4E3B\u9898");
  });
  const storedTheme = localStorage.getItem("mh-theme");
  document.documentElement.dataset.theme = storedTheme === "light" ? "light" : "dark";

  function updateClock() {
    setText("#clock", new Date().toLocaleTimeString("zh-CN", { hour12: false }));
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopPolling();
    else if (!$("#app-view").classList.contains("hidden")) { loadDashboard({ silent: true }); startPolling(); }
  });

  boot();
})();
</script>
</body>
</html>
`;

// ../edge-relay/cf-worker-relay/src/proto.ts
var MAGIC = 77;
var VERSION = 2;
var LEGACY_VERSION = 1;
var HEADER_LEN = 32;
var MAX_FRAME = 1400;
var MAX_WIRE_FRAME = HEADER_LEN + MAX_FRAME;
var BROADCAST_HEX = "ffffffffffffffff";
var OFF = {
  magic: 0,
  version: 1,
  msgType: 2,
  flags: 3,
  ttl: 4,
  /** ADR-0016：v2 中为 `key_meta`（高 4 位 key_slot / 低 4 位 qos_class），v1 必须为 0。 */
  keyMeta: 5,
  payloadLen: 6,
  src: 8,
  dst: 16,
  counter: 24
};
var MESSAGE_TYPES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
var MSG_TYPE_HANDSHAKE = 1;
var MSG_TYPE_GOSSIP = 2;
var MSG_TYPE_PING = 3;
var MSG_TYPE_HOLE_PUNCH = 5;
var MSG_TYPE_UDP_PROBE = 8;
var MSG_TYPE_DEVICE_CREDENTIAL = 9;
var MSG_TYPE_REVOCATION = 10;
var SIGNALING_MESSAGE_TYPES = [
  MSG_TYPE_HANDSHAKE,
  MSG_TYPE_GOSSIP,
  MSG_TYPE_PING,
  MSG_TYPE_HOLE_PUNCH,
  MSG_TYPE_DEVICE_CREDENTIAL,
  MSG_TYPE_REVOCATION
];
function isSignalingMessageType(msgType) {
  return SIGNALING_MESSAGE_TYPES.includes(msgType);
}
var FLAG_RELAYED = 2;
function nodeIdHex(bytes, offset) {
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    const byte = bytes[offset + i] ?? 0;
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}
function fail(reason) {
  return { ok: false, reason };
}
function parseFrame(input) {
  if (input.length > MAX_WIRE_FRAME) {
    return fail("oversize");
  }
  if (input.length < HEADER_LEN) {
    return fail("short");
  }
  if (input[OFF.magic] !== MAGIC) {
    return fail("bad_magic");
  }
  const version = input[OFF.version];
  if (version !== VERSION && version !== LEGACY_VERSION) {
    return fail("bad_version");
  }
  const isLegacy = version === LEGACY_VERSION;
  const msgType = input[OFF.msgType] ?? 0;
  if (!MESSAGE_TYPES.includes(msgType)) {
    return fail("unknown_type");
  }
  const keyMeta = input[OFF.keyMeta] ?? 1;
  if (isLegacy && keyMeta !== 0) {
    return fail("reserved_nonzero");
  }
  const ttl = input[OFF.ttl] ?? 0;
  if (ttl > 64) {
    return fail("ttl_out_of_range");
  }
  const payloadLen = (input[OFF.payloadLen] ?? 0) << 8 | (input[OFF.payloadLen + 1] ?? 0);
  if (HEADER_LEN + payloadLen !== input.length) {
    return fail("length_mismatch");
  }
  const src = nodeIdHex(input, OFF.src);
  const dst = nodeIdHex(input, OFF.dst);
  return {
    ok: true,
    frame: {
      frame: input,
      msgType,
      flags: input[OFF.flags] ?? 0,
      ttl,
      keyMeta,
      keySlot: keyMeta >> 4,
      qosClass: keyMeta & 15,
      payloadLen,
      src,
      dst,
      broadcast: dst === BROADCAST_HEX
    }
  };
}
function decideForward(parsed, senderPeerId, peerIds, options = {}) {
  if (parsed.ttl <= 1) {
    return { kind: "drop", reason: "ttl_exhausted" };
  }
  if (parsed.src !== senderPeerId) {
    return { kind: "drop", reason: "src_mismatch" };
  }
  if (parsed.msgType === MSG_TYPE_UDP_PROBE) {
    return { kind: "drop", reason: "udp_probe_not_relayed" };
  }
  if (options.signalingOnly && !isSignalingMessageType(parsed.msgType)) {
    return { kind: "drop", reason: "signaling_only" };
  }
  const list = Array.isArray(peerIds) ? peerIds : null;
  const set = list ? null : peerIds;
  const count = list ? list.length : set.size;
  const has = (peer) => list ? list.includes(peer) : set.has(peer);
  if (parsed.broadcast) {
    if (count <= 1) {
      return { kind: "drop", reason: "no_members" };
    }
    return { kind: "broadcast" };
  }
  if (parsed.dst === senderPeerId) {
    return { kind: "drop", reason: "self_unicast" };
  }
  if (!has(parsed.dst)) {
    return { kind: "drop", reason: "unknown_target" };
  }
  return { kind: "unicast", target: parsed.dst };
}
function prepareForwardFrame(parsed) {
  const out = parsed.frame.slice();
  out[OFF.ttl] = parsed.ttl - 1;
  out[OFF.flags] = parsed.flags | FLAG_RELAYED;
  return out;
}
var SlidingWindow = class {
  limits;
  bucketMs;
  bucketCount;
  buckets;
  totalBytes = 0;
  totalPackets = 0;
  current = null;
  nextExpireAt = 0;
  constructor(limits) {
    if (limits.windowMs <= 0 || limits.maxBytes <= 0 || limits.maxPackets <= 0) {
      throw new Error("invalid rate limits");
    }
    this.limits = limits;
    this.bucketMs = Math.max(1, Math.ceil(limits.windowMs / 10));
    this.bucketCount = Math.ceil(limits.windowMs / this.bucketMs) + 1;
    this.buckets = Array.from({ length: this.bucketCount }, () => ({ start: 0, bytes: 0, packets: 0 }));
  }
  expire(nowMs) {
    if (nowMs < this.nextExpireAt) return;
    this.nextExpireAt = nowMs + this.bucketMs;
    const cutoff = nowMs - this.limits.windowMs;
    for (const bucket of this.buckets) {
      if (bucket.packets !== 0 && bucket.start <= cutoff) {
        this.totalBytes -= bucket.bytes;
        this.totalPackets -= bucket.packets;
        if (this.current === bucket) this.current = null;
        bucket.start = 0;
        bucket.bytes = 0;
        bucket.packets = 0;
      }
    }
  }
  bucketFor(nowMs) {
    const start = Math.floor(nowMs / this.bucketMs) * this.bucketMs;
    if (this.current && this.current.start === start) return this.current;
    for (const bucket of this.buckets) {
      if (bucket.start === start) {
        this.current = bucket;
        return bucket;
      }
    }
    for (const bucket of this.buckets) {
      if (bucket.packets === 0) {
        bucket.start = start;
        this.current = bucket;
        return bucket;
      }
    }
    let oldest = this.buckets[0];
    for (const bucket of this.buckets) {
      if (bucket.start < oldest.start) oldest = bucket;
    }
    this.totalBytes -= oldest.bytes;
    this.totalPackets -= oldest.packets;
    oldest.start = start;
    oldest.bytes = 0;
    oldest.packets = 0;
    this.current = oldest;
    return oldest;
  }
  allow(nowMs, bytes) {
    if (!Number.isFinite(nowMs) || !Number.isFinite(bytes) || bytes < 0) {
      return { allowed: false, reason: "bytes", retryAfterMs: this.limits.windowMs };
    }
    this.expire(nowMs);
    if (this.totalBytes + bytes > this.limits.maxBytes) {
      return { allowed: false, reason: "bytes", retryAfterMs: this.retryAfter(nowMs) };
    }
    if (this.totalPackets + 1 > this.limits.maxPackets) {
      return { allowed: false, reason: "packets", retryAfterMs: this.retryAfter(nowMs) };
    }
    const bucket = this.bucketFor(nowMs);
    bucket.bytes += bytes;
    bucket.packets += 1;
    this.totalBytes += bytes;
    this.totalPackets += 1;
    return { allowed: true };
  }
  retryAfter(nowMs) {
    let earliest = Number.POSITIVE_INFINITY;
    for (const bucket of this.buckets) {
      if (bucket.packets !== 0 && bucket.start < earliest) earliest = bucket.start;
    }
    if (!Number.isFinite(earliest)) return this.limits.windowMs;
    return Math.max(0, earliest + this.limits.windowMs - nowMs);
  }
  /** 窗口内当前用量（观测 / 单测）。 */
  usage(nowMs) {
    this.expire(nowMs);
    return { bytes: this.totalBytes, packets: this.totalPackets };
  }
};
function validatePeerId(raw) {
  return typeof raw === "string" && /^[0-9a-f]{16}$/.test(raw);
}
function validateNetworkHash(raw) {
  return typeof raw === "string" && /^[0-9a-f]{8,64}$/.test(raw);
}
function networkHashFromPath(pathname) {
  const match = /^\/mesh\/([^/]+)$/.exec(pathname);
  if (!match) {
    return null;
  }
  const hash = match[1] ?? null;
  return validateNetworkHash(hash) ? hash : null;
}
function roomLogPrefix(networkHash) {
  return networkHash.slice(0, 4);
}

// ../edge-relay/cf-worker-relay/src/index.ts
var DEFAULT_LIMITS = {
  windowMs: 1e3,
  maxBytes: 4 * 1024 * 1024,
  maxPackets: 8e3
};
var OFFICIAL_DEFAULT_LIMITS = {
  windowMs: 1e3,
  maxBytes: 512 * 1024,
  maxPackets: 1e3
};
var DEFAULT_ROOM_LIMITS = {
  windowMs: 1e3,
  maxBytes: 8 * 1024 * 1024,
  maxPackets: 16e3
};
var OFFICIAL_DEFAULT_ROOM_LIMITS = {
  windowMs: 1e3,
  maxBytes: 1024 * 1024,
  maxPackets: 2e3
};
var DEFAULT_BROADCAST_MAX_PACKETS = 40;
var OFFICIAL_DEFAULT_BROADCAST_MAX_PACKETS = 20;
var DEFAULT_MAX_PEERS = 512;
var OFFICIAL_DEFAULT_MAX_PEERS = 64;
var MAX_PEERS_HARD_CAP = 4096;
var EDGE_VERSION = "2026.12.3";
var SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var SESSION_COOKIE = "__Host-mh_session";
var CSRF_COOKIE = "mh_csrf";
var MAX_JSON_BYTES = 16 * 1024;
var STALE_MS = 9e4;
var SLOW_PEER_BUFFERED_BYTES = 512 * 1024;
var MAX_SAMPLE_ROWS = 288;
var SAMPLE_RETENTION_DAYS = 7;
var OFFLINE_DEVICE_RETENTION_DAYS = 90;
var SESSION_RETENTION_MS = 8 * 24 * 60 * 60 * 1e3;
var SESSION_EXPIRED_GRACE_MS = SESSION_RETENTION_MS - SESSION_TTL_MS;
function envInt(raw, fallback, min, max) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
}
function isOfficialOnly(env) {
  const raw = (env.OFFICIAL_RELAY_ONLY ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}
function isSignalingOnly(env) {
  const raw = (env.SIGNALING_ONLY ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}
function usesTightLimits(env) {
  return isOfficialOnly(env) || isSignalingOnly(env);
}
function signalingOnlyEnabled(env) {
  return isOfficialOnly(env) || isSignalingOnly(env);
}
function limitsFromEnv(env) {
  const base = usesTightLimits(env) ? OFFICIAL_DEFAULT_LIMITS : DEFAULT_LIMITS;
  return {
    windowMs: envInt(env.WINDOW_MS, base.windowMs, 1, 6e4),
    maxBytes: envInt(env.MAX_BYTES_PER_WINDOW, base.maxBytes, 32, 1 << 30),
    maxPackets: envInt(env.MAX_PACKETS_PER_WINDOW, base.maxPackets, 1, 1e6)
  };
}
function roomLimitsFromEnv(env) {
  const base = usesTightLimits(env) ? OFFICIAL_DEFAULT_ROOM_LIMITS : DEFAULT_ROOM_LIMITS;
  return {
    windowMs: envInt(env.WINDOW_MS, base.windowMs, 1, 6e4),
    maxBytes: envInt(env.ROOM_MAX_BYTES_PER_WINDOW, base.maxBytes, 32, 1 << 30),
    maxPackets: envInt(env.ROOM_MAX_PACKETS_PER_WINDOW, base.maxPackets, 1, 1e6)
  };
}
function broadcastLimitsFromEnv(env) {
  const base = usesTightLimits(env) ? OFFICIAL_DEFAULT_ROOM_LIMITS : DEFAULT_ROOM_LIMITS;
  const maxPackets = envInt(
    env.BROADCAST_MAX_PACKETS_PER_WINDOW,
    usesTightLimits(env) ? OFFICIAL_DEFAULT_BROADCAST_MAX_PACKETS : DEFAULT_BROADCAST_MAX_PACKETS,
    1,
    1e5
  );
  return {
    windowMs: envInt(env.WINDOW_MS, base.windowMs, 1, 6e4),
    // 广播帧只按包数限速；字节上限设得足够高，仅用于满足 SlidingWindow 的双限结构。
    maxBytes: 1 << 30,
    maxPackets
  };
}
function maxPeersFromEnv(env) {
  const fallback = usesTightLimits(env) ? OFFICIAL_DEFAULT_MAX_PEERS : DEFAULT_MAX_PEERS;
  return envInt(env.MAX_PEERS_PER_ROOM, fallback, 1, MAX_PEERS_HARD_CAP);
}
function isWebSocketUpgrade(request) {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}
function validatedTarget(request) {
  const url = new URL(request.url);
  const hash = networkHashFromPath(url.pathname);
  const peerId = url.searchParams.get("peer_id");
  if (!hash || typeof peerId !== "string" || !validatePeerId(peerId)) {
    return null;
  }
  return { hash, peerId };
}
var SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains"
};
function json(data, status = 200, cookies = [], extraHeaders = {}) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    ...SECURITY_HEADERS,
    ...extraHeaders
  });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(JSON.stringify(data), { status, headers });
}
function html(body, nonce) {
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    // 面板用少量内联样式/进度条宽度；脚本仍严格 nonce，不接受内联事件。
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join("; ");
  return new Response(body, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...SECURITY_HEADERS,
      "Content-Security-Policy": csp
    }
  });
}
function requestTooLarge(request) {
  const raw = request.headers.get("Content-Length");
  if (!raw) return false;
  const length = Number(raw);
  return Number.isFinite(length) && length > MAX_JSON_BYTES;
}
function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() || "unknown";
}
var rateBuckets = /* @__PURE__ */ new Map();
function allowRate(key, limit, windowMs) {
  const now = Date.now();
  if (rateBuckets.size > 2e3) {
    for (const [entryKey, bucket] of rateBuckets) {
      if (now - bucket.windowStart >= windowMs) rateBuckets.delete(entryKey);
    }
  }
  const existing = rateBuckets.get(key);
  if (!existing || now - existing.windowStart >= windowMs) {
    rateBuckets.set(key, { windowStart: now, count: 1 });
    return true;
  }
  if (existing.count >= limit) return false;
  existing.count += 1;
  return true;
}
function resetRateLimits() {
  rateBuckets.clear();
}
function parseCookies(request) {
  const header = request.headers.get("Cookie") || "";
  const out = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}
function sessionCookie(token, maxAgeSeconds) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}
function csrfCookie(token, maxAgeSeconds) {
  return `${CSRF_COOKIE}=${encodeURIComponent(token)}; Path=/; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}
function clearCookie(name) {
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}
function clearCsrfCookie() {
  return `${CSRF_COOKIE}=; Path=/; Secure; SameSite=Strict; Max-Age=0`;
}
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function b64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function unb64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function deriveHash(password, salt) {
  const km = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits"
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 1e5, hash: "SHA-256" },
    km,
    256
  );
  return b64(new Uint8Array(bits));
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function hasPassword(env) {
  const row = await env.DB.prepare("SELECT password_hash FROM auth WHERE id=1").first();
  return !!row?.password_hash;
}
async function getSession(request, env) {
  const cookies = parseCookies(request);
  const authorization = request.headers.get("Authorization") || "";
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim() || "";
  const headerToken = request.headers.get("X-Monitor-Session") || "";
  const token = bearer || headerToken || cookies[SESSION_COOKIE] || "";
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    "SELECT token_hash, csrf_hash, expires_at_ms FROM sessions WHERE token_hash=?1"
  ).bind(tokenHash).first();
  if (!row) return null;
  if (Date.now() > row.expires_at_ms) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?1").bind(tokenHash).run();
    return null;
  }
  return {
    tokenHash: row.token_hash,
    csrfHash: row.csrf_hash,
    expiresAtMs: row.expires_at_ms,
    viaCookie: !bearer && !headerToken
  };
}
async function requireCsrf(request, session) {
  if (!session.viaCookie) return null;
  const cookies = parseCookies(request);
  const cookieToken = cookies[CSRF_COOKIE] || "";
  const headerToken = request.headers.get("X-CSRF-Token") || "";
  if (!cookieToken || !headerToken || !timingSafeEqual(cookieToken, headerToken)) {
    return json({ code: "csrf", message: "invalid csrf token" }, 403);
  }
  const hash = await sha256Hex(headerToken);
  if (!timingSafeEqual(hash, session.csrfHash)) {
    return json({ code: "csrf", message: "invalid csrf token" }, 403);
  }
  return null;
}
function setupTokenFrom(request, body) {
  return request.headers.get("X-Setup-Token") || (typeof body.setupToken === "string" ? body.setupToken : "");
}
function validSetupToken(env, provided) {
  return !!env.MONITOR_SETUP_TOKEN && timingSafeEqual(provided, env.MONITOR_SETUP_TOKEN);
}
function passwordFromBody(body, key = "password") {
  return typeof body[key] === "string" ? body[key] : "";
}
async function readBody(request) {
  if (requestTooLarge(request)) return null;
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}
async function handleAuthStatus(request, env) {
  const session = await getSession(request, env);
  return json({
    setupRequired: !await hasPassword(env),
    authenticated: !!session,
    dashboard: true,
    apiVersion: 1,
    version: env.EDGE_VERSION || EDGE_VERSION
  });
}
async function handleAuthSetup(request, env) {
  if (!await allowAuthAttempt(request, env, "setup", 20)) {
    return json({ code: "rate_limited", message: "too many setup attempts" }, 429, [], {
      "Retry-After": "60"
    });
  }
  if (await hasPassword(env)) {
    return json({ code: "conflict", message: "password already set; use /auth/reset" }, 409);
  }
  const body = await readBody(request);
  if (!body) return json({ code: "bad_request", message: "invalid json" }, 400);
  if (!env.MONITOR_SETUP_TOKEN) {
    return json({ code: "setup_token_missing", message: "MONITOR_SETUP_TOKEN is not configured" }, 503);
  }
  if (!validSetupToken(env, setupTokenFrom(request, body))) {
    return json({ code: "unauthorized", message: "invalid setup token" }, 401);
  }
  const password = passwordFromBody(body);
  if (password.length < 8 || password.length > 256) {
    return json({ code: "bad_request", message: "password must be 8..256 chars" }, 400);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await deriveHash(password, salt);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO auth (id, password_hash, salt, updated_at_ms) VALUES (1, ?1, ?2, ?3) ON CONFLICT(id) DO NOTHING"
  ).bind(hash, b64(salt), now).run();
  const check = await env.DB.prepare("SELECT password_hash FROM auth WHERE id=1").first();
  if (check?.password_hash !== hash) {
    return json({ code: "conflict", message: "password already set by another request" }, 409);
  }
  return json({ ok: true });
}
async function handleAuthReset(request, env) {
  if (!await allowAuthAttempt(request, env, "reset", 10)) {
    return json({ code: "rate_limited", message: "too many reset attempts" }, 429, [], {
      "Retry-After": "60"
    });
  }
  if (!env.MONITOR_SETUP_TOKEN) {
    return json({ code: "setup_token_missing", message: "MONITOR_SETUP_TOKEN is not configured" }, 503);
  }
  const body = await readBody(request);
  if (!body) return json({ code: "bad_request", message: "invalid json" }, 400);
  if (!validSetupToken(env, setupTokenFrom(request, body))) {
    return json({ code: "unauthorized", message: "invalid setup token" }, 401);
  }
  const password = passwordFromBody(body);
  if (password.length < 8 || password.length > 256) {
    return json({ code: "bad_request", message: "password must be 8..256 chars" }, 400);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await deriveHash(password, salt);
  await env.DB.prepare(
    "INSERT INTO auth (id, password_hash, salt, updated_at_ms) VALUES (1, ?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET password_hash=excluded.password_hash, salt=excluded.salt, updated_at_ms=excluded.updated_at_ms"
  ).bind(hash, b64(salt), Date.now()).run();
  await env.DB.prepare("DELETE FROM sessions").run();
  return json({ ok: true, reset: true });
}
async function allowAuthAttempt(request, env, kind, limit = 10) {
  const now = Date.now();
  const bucket = Math.floor(now / 6e4);
  const ip = clientIp(request);
  const key = `${kind}:${ip}:${bucket}`;
  if (!allowRate(`auth-gate:${kind}:${ip}`, limit * 3, 6e4)) return false;
  try {
    const row = await env.DB.prepare(
      "INSERT INTO auth_attempts (key, window_start_ms, count) VALUES (?1, ?2, 1) ON CONFLICT(key) DO UPDATE SET count=auth_attempts.count+1 RETURNING count"
    ).bind(key, now).first();
    const count = Number(row?.count ?? 1);
    if (count === 1) {
      await env.DB.prepare("DELETE FROM auth_attempts WHERE window_start_ms < ?1").bind(now - 36e5).run().catch(() => {
      });
    }
    return count <= limit;
  } catch {
    return allowRate(`${kind}:${clientIp(request)}`, limit, 6e4);
  }
}
async function authenticatePassword(env, password) {
  const row = await env.DB.prepare("SELECT password_hash, salt FROM auth WHERE id=1").first();
  if (!row) return null;
  const hash = await deriveHash(password, unb64(row.salt));
  if (!timingSafeEqual(hash, row.password_hash)) return null;
  const token = randomHex(32);
  const csrfToken = randomHex(24);
  const tokenHash = await sha256Hex(token);
  const csrfHash = await sha256Hex(csrfToken);
  const now = Date.now();
  const expiresAtMs = now + SESSION_TTL_MS;
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, csrf_hash, created_at_ms, expires_at_ms) VALUES (?1, ?2, ?3, ?4)"
  ).bind(tokenHash, csrfHash, now, expiresAtMs).run();
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at_ms < ?1").bind(now).run().catch(() => {
  });
  return { token, csrfToken, expiresAtMs };
}
async function handleAuthLogin(request, env) {
  if (!await allowAuthAttempt(request, env, "login", 10)) {
    return json({ code: "rate_limited", message: "too many login attempts" }, 429, [], {
      "Retry-After": "60"
    });
  }
  if (!await hasPassword(env)) {
    return json({ code: "setup_required", message: "password not set" }, 412);
  }
  const body = await readBody(request);
  if (!body) return json({ code: "bad_request", message: "invalid json" }, 400);
  const password = passwordFromBody(body);
  if (password.length < 1 || password.length > 256) {
    return json({ code: "unauthorized", message: "invalid password" }, 401);
  }
  const issued = await authenticatePassword(env, password);
  if (!issued) return json({ code: "unauthorized", message: "invalid password" }, 401);
  const maxAge = Math.floor(SESSION_TTL_MS / 1e3);
  return json(
    { ok: true, csrfToken: issued.csrfToken, expiresAtMs: issued.expiresAtMs },
    200,
    [sessionCookie(issued.token, maxAge), csrfCookie(issued.csrfToken, maxAge)]
  );
}
async function handleAuthToken(request, env) {
  if (!await allowAuthAttempt(request, env, "token", 10)) {
    return json({ code: "rate_limited", message: "too many token attempts" }, 429, [], {
      "Retry-After": "60"
    });
  }
  if (!await hasPassword(env)) {
    return json({ code: "setup_required", message: "password not set" }, 412);
  }
  const body = await readBody(request);
  if (!body) return json({ code: "bad_request", message: "invalid json" }, 400);
  const issued = await authenticatePassword(env, passwordFromBody(body));
  if (!issued) return json({ code: "unauthorized", message: "invalid password" }, 401);
  return json({
    ok: true,
    token: issued.token,
    csrfToken: issued.csrfToken,
    expiresAtMs: issued.expiresAtMs
  });
}
async function handleAuthLogout(request, env) {
  const session = await getSession(request, env);
  if (session) {
    const csrfError = await requireCsrf(request, session);
    if (csrfError) return csrfError;
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?1").bind(session.tokenHash).run();
  }
  return json({ ok: true }, 200, [clearCookie(SESSION_COOKIE), clearCsrfCookie()]);
}
async function handleAuthChangePassword(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  const csrfError = await requireCsrf(request, session);
  if (csrfError) return csrfError;
  if (!allowRate(`password-change:${session.tokenHash}`, 5, 6e4)) {
    return json({ code: "rate_limited", message: "too many password changes" }, 429, [], {
      "Retry-After": "60"
    });
  }
  const body = await readBody(request);
  if (!body) return json({ code: "bad_request", message: "invalid json" }, 400);
  const oldPassword = passwordFromBody(body, "oldPassword");
  const newPassword = passwordFromBody(body, "newPassword");
  if (newPassword.length < 8 || newPassword.length > 256) {
    return json({ code: "bad_request", message: "new password must be 8..256 chars" }, 400);
  }
  const row = await env.DB.prepare("SELECT password_hash, salt FROM auth WHERE id=1").first();
  if (!row) return json({ code: "internal", message: "auth not configured" }, 500);
  const oldHash = await deriveHash(oldPassword, unb64(row.salt));
  if (!timingSafeEqual(oldHash, row.password_hash)) {
    return json({ code: "unauthorized", message: "invalid old password" }, 401);
  }
  const newSalt = crypto.getRandomValues(new Uint8Array(16));
  const newHash = await deriveHash(newPassword, newSalt);
  await env.DB.prepare("UPDATE auth SET password_hash=?1, salt=?2, updated_at_ms=?3 WHERE id=1").bind(newHash, b64(newSalt), Date.now()).run();
  await env.DB.prepare("DELETE FROM sessions WHERE token_hash<>?1").bind(session.tokenHash).run();
  const nextCsrf = randomHex(24);
  await env.DB.prepare("UPDATE sessions SET csrf_hash=?1 WHERE token_hash=?2").bind(await sha256Hex(nextCsrf), session.tokenHash).run();
  return json({ ok: true, csrfToken: nextCsrf }, 200, [
    csrfCookie(nextCsrf, Math.floor(SESSION_TTL_MS / 1e3))
  ]);
}
function textField(body, key, max) {
  const value = body[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}
function intField(body, key, min, max) {
  const value = body[key];
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
async function handleHeartbeat(request, env) {
  if (!env.MONITOR_TOKEN) {
    return json({ code: "monitor_disabled", message: "MONITOR_TOKEN is not configured" }, 503);
  }
  if (!allowRate(`heartbeat:${clientIp(request)}`, 120, 6e4)) {
    return json({ code: "rate_limited", message: "too many heartbeats" }, 429, [], {
      "Retry-After": "60"
    });
  }
  const token = request.headers.get("X-Monitor-Token") || "";
  if (!timingSafeEqual(token, env.MONITOR_TOKEN)) {
    return json({ code: "unauthorized", message: "invalid monitor token" }, 401);
  }
  if (requestTooLarge(request)) return json({ code: "payload_too_large", message: "body too large" }, 413);
  let body;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("object");
    body = parsed;
  } catch {
    return json({ code: "bad_request", message: "invalid json" }, 400);
  }
  const nodeId = String(body.node_id ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(nodeId)) {
    return json({ code: "bad_request", message: "node_id must be 16 hex" }, 400);
  }
  const now = Date.now();
  const alias = textField(body, "alias", 64);
  const vip = textField(body, "virtual_ipv4", 48);
  const version = textField(body, "version", 32);
  const pathTierRaw = textField(body, "path_tier", 16);
  const pathTier = pathTierRaw && ["direct", "relay", "mixed", "unknown"].includes(pathTierRaw) ? pathTierRaw : null;
  const relayConnected = body.relay_connected === true ? 1 : body.relay_connected === false ? 0 : null;
  const directPeers = intField(body, "direct_peers", 0, 4096);
  const relayPeers = intField(body, "relay_peers", 0, 4096);
  const totalPeers = intField(body, "total_peers", 0, 4096);
  const avgRtt = intField(body, "avg_rtt_ms", 0, 6e5);
  const p95Rtt = intField(body, "p95_rtt_ms", 0, 6e5);
  const txBytes = intField(body, "tx_bytes", 0, Number.MAX_SAFE_INTEGER);
  const rxBytes = intField(body, "rx_bytes", 0, Number.MAX_SAFE_INTEGER);
  const uptime = intField(body, "uptime_s", 0, 2147483647);
  const online = body.online === false ? 0 : 1;
  const ip = request.headers.get("CF-Connecting-IP") || null;
  await env.DB.prepare(
    `INSERT INTO devices (
       node_id, alias, virtual_ipv4, version, last_ip, online, last_seen_ms, updated_at_ms,
       first_seen_ms, path_tier, relay_connected, direct_peers, relay_peers, total_peers,
       avg_rtt_ms, p95_rtt_ms, tx_bytes, rx_bytes, uptime_s, last_sample_bucket
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7,
       ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
     ON CONFLICT(node_id) DO UPDATE SET
       alias=excluded.alias, virtual_ipv4=excluded.virtual_ipv4, version=excluded.version,
       last_ip=excluded.last_ip, online=excluded.online, last_seen_ms=excluded.last_seen_ms,
       updated_at_ms=excluded.updated_at_ms, path_tier=excluded.path_tier,
       relay_connected=excluded.relay_connected, direct_peers=excluded.direct_peers,
       relay_peers=excluded.relay_peers, total_peers=excluded.total_peers,
       avg_rtt_ms=excluded.avg_rtt_ms, p95_rtt_ms=excluded.p95_rtt_ms,
       tx_bytes=excluded.tx_bytes, rx_bytes=excluded.rx_bytes, uptime_s=excluded.uptime_s,
       last_sample_bucket=excluded.last_sample_bucket`
  ).bind(
    nodeId,
    alias,
    vip,
    version,
    ip,
    online,
    now,
    pathTier,
    relayConnected,
    directPeers,
    relayPeers,
    totalPeers,
    avgRtt,
    p95Rtt,
    txBytes,
    rxBytes,
    uptime,
    Math.floor(now / 3e5) * 3e5
  ).run();
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO device_samples
       (node_id, bucket_ms, online, path_tier, relay_connected, direct_peers, relay_peers,
        avg_rtt_ms, p95_rtt_ms, tx_bytes, rx_bytes)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`
    ).bind(
      nodeId,
      Math.floor(now / 3e5) * 3e5,
      online,
      pathTier,
      relayConnected,
      directPeers,
      relayPeers,
      avgRtt,
      p95Rtt,
      txBytes,
      rxBytes
    ).run();
  } catch {
  }
  return json({
    ok: true,
    node_id: nodeId,
    ts: now,
    nextHeartbeatMs: 3e4,
    staleAfterMs: STALE_MS,
    limits: {
      maxPeers: maxPeersFromEnv(env),
      windowMs: limitsFromEnv(env).windowMs
    }
  });
}
function publicDevice(row, now) {
  const lastSeenMs = Number(row.last_seen_ms || 0);
  return {
    nodeId: row.node_id,
    alias: row.alias,
    virtualIpv4: row.virtual_ipv4,
    version: row.version,
    lastIp: row.last_ip,
    online: row.online === 1 && now - lastSeenMs < STALE_MS,
    lastSeenMs,
    firstSeenMs: row.first_seen_ms ?? lastSeenMs,
    pathTier: row.path_tier ?? "unknown",
    relayConnected: row.relay_connected === 1,
    directPeers: Number(row.direct_peers ?? 0),
    relayPeers: Number(row.relay_peers ?? 0),
    totalPeers: Number(row.total_peers ?? 0),
    avgRttMs: row.avg_rtt_ms == null ? null : Number(row.avg_rtt_ms),
    p95RttMs: row.p95_rtt_ms == null ? null : Number(row.p95_rtt_ms),
    txBytes: Number(row.tx_bytes ?? 0),
    rxBytes: Number(row.rx_bytes ?? 0),
    uptimeS: Number(row.uptime_s ?? 0)
  };
}
async function handleDevices(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  const url = new URL(request.url);
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
  const { results } = await env.DB.prepare(
    `SELECT node_id, alias, virtual_ipv4, version, last_ip, online, last_seen_ms, first_seen_ms,
            path_tier, relay_connected, direct_peers, relay_peers, total_peers, avg_rtt_ms,
            p95_rtt_ms, tx_bytes, rx_bytes, uptime_s
     FROM devices ORDER BY last_seen_ms DESC LIMIT ?1`
  ).bind(limit).all();
  const now = Date.now();
  return json({
    devices: (results || []).map((row) => publicDevice(row, now)),
    total: (results || []).length,
    generatedAtMs: now
  });
}
function rangeMs(raw) {
  switch (raw) {
    case "1h":
      return 60 * 60 * 1e3;
    case "6h":
      return 6 * 60 * 60 * 1e3;
    case "30d":
      return 30 * 24 * 60 * 60 * 1e3;
    case "7d":
      return 7 * 24 * 60 * 60 * 1e3;
    case "24h":
    default:
      return 24 * 60 * 60 * 1e3;
  }
}
async function handleOverview(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  const url = new URL(request.url);
  const range = ["1h", "6h", "24h", "7d", "30d"].includes(url.searchParams.get("range") || "") ? url.searchParams.get("range") : "24h";
  const since = Date.now() - rangeMs(range);
  const seriesBucketMs = range === "30d" ? 36e5 : range === "7d" ? 18e5 : 3e5;
  const now = Date.now();
  const totals = await env.DB.prepare(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN online=1 AND last_seen_ms>=?1 THEN 1 ELSE 0 END) AS online,
       SUM(CASE WHEN last_seen_ms<?1 THEN 1 ELSE 0 END) AS stale,
       SUM(CASE WHEN path_tier='relay' OR relay_connected=1 THEN 1 ELSE 0 END) AS relay,
       SUM(CASE WHEN path_tier='direct' THEN 1 ELSE 0 END) AS direct,
       AVG(avg_rtt_ms) AS avg_rtt,
       MAX(p95_rtt_ms) AS p95_rtt,
       SUM(tx_bytes) AS tx_bytes,
       SUM(rx_bytes) AS rx_bytes
     FROM devices`
  ).bind(now - STALE_MS).first();
  let series = [];
  let paths = [];
  let versions = [];
  try {
    const samples = await env.DB.prepare(
      `SELECT CAST(bucket_ms / ?1 AS INTEGER) * ?1 AS bucket_ms,
              COUNT(*) AS samples,
              SUM(online) AS online,
              AVG(avg_rtt_ms) AS avg_rtt,
              MAX(p95_rtt_ms) AS p95_rtt
       FROM device_samples WHERE bucket_ms>=?2
       GROUP BY CAST(bucket_ms / ?1 AS INTEGER)
       ORDER BY bucket_ms ASC LIMIT 1000`
    ).bind(seriesBucketMs, since).all();
    series = (samples.results || []).map((row) => ({
      ts: Number(row.bucket_ms || 0),
      online: Number(row.online || 0),
      samples: Number(row.samples || 0),
      avgRttMs: row.avg_rtt == null ? null : Math.round(Number(row.avg_rtt)),
      p95RttMs: row.p95_rtt == null ? null : Number(row.p95_rtt)
    }));
    const pathRows = await env.DB.prepare(
      "SELECT COALESCE(path_tier, 'unknown') AS path, COUNT(*) AS count FROM devices GROUP BY path ORDER BY count DESC LIMIT 8"
    ).all();
    paths = (pathRows.results || []).map((row) => ({ path: row.path, count: Number(row.count) }));
    const versionRows = await env.DB.prepare(
      "SELECT COALESCE(version, 'unknown') AS version, COUNT(*) AS count FROM devices GROUP BY version ORDER BY count DESC LIMIT 8"
    ).all();
    versions = (versionRows.results || []).map((row) => ({ version: row.version, count: Number(row.count) }));
  } catch {
  }
  return json({
    generatedAtMs: now,
    range,
    totals: {
      total: Number(totals?.total || 0),
      online: Number(totals?.online || 0),
      stale: Number(totals?.stale || 0),
      relay: Number(totals?.relay || 0),
      direct: Number(totals?.direct || 0),
      avgRttMs: totals?.avg_rtt == null ? null : Math.round(Number(totals.avg_rtt)),
      p95RttMs: totals?.p95_rtt == null ? null : Number(totals.p95_rtt),
      txBytes: Number(totals?.tx_bytes || 0),
      rxBytes: Number(totals?.rx_bytes || 0)
    },
    series,
    paths,
    versions,
    relay: {
      maxPeers: maxPeersFromEnv(env),
      limits: limitsFromEnv(env),
      staleAfterMs: STALE_MS
    }
  });
}
async function handleDevicesApi(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  const url = new URL(request.url);
  const page = Math.min(1e4, Math.max(1, Number(url.searchParams.get("page")) || 1));
  const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get("pageSize")) || 25));
  const q = (url.searchParams.get("q") || "").trim().slice(0, 64);
  const status = (url.searchParams.get("status") || "").trim();
  const path = (url.searchParams.get("path") || "").trim();
  const sortKey = (url.searchParams.get("sort") || "lastSeen").trim();
  const order = (url.searchParams.get("order") || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
  const sortMap = {
    alias: "alias",
    lastSeen: "last_seen_ms",
    firstSeen: "first_seen_ms",
    path: "path_tier",
    rtt: "avg_rtt_ms",
    peers: "total_peers",
    version: "version"
  };
  const sort = sortMap[sortKey] || "last_seen_ms";
  const where = ["1=1"];
  const params = [];
  if (q) {
    where.push("(node_id LIKE ? OR alias LIKE ? OR virtual_ipv4 LIKE ? OR version LIKE ?)");
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  if (status === "online") where.push("online=1 AND last_seen_ms>=?");
  if (status === "stale") where.push("last_seen_ms<?");
  if (status === "relay") where.push("(path_tier='relay' OR relay_connected=1)");
  if (status === "direct") where.push("path_tier='direct'");
  if (status === "online" || status === "stale") params.push(status === "online" ? Date.now() - STALE_MS : Date.now() - STALE_MS);
  if (path && ["direct", "relay", "mixed", "unknown"].includes(path)) {
    where.push("COALESCE(path_tier,'unknown')=?");
    params.push(path);
  }
  const whereSql = where.join(" AND ");
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS total FROM devices WHERE ${whereSql}`).bind(...params).first();
  const offset = (page - 1) * pageSize;
  const rows = await env.DB.prepare(
    `SELECT node_id, alias, virtual_ipv4, version, last_ip, online, last_seen_ms, first_seen_ms,
            path_tier, relay_connected, direct_peers, relay_peers, total_peers, avg_rtt_ms,
            p95_rtt_ms, tx_bytes, rx_bytes, uptime_s
     FROM devices WHERE ${whereSql} ORDER BY ${sort} ${order} LIMIT ? OFFSET ?`
  ).bind(...params, pageSize, offset).all();
  const now = Date.now();
  return json({
    devices: (rows.results || []).map((row) => publicDevice(row, now)),
    total: Number(totalRow?.total || 0),
    page,
    pageSize,
    generatedAtMs: now
  });
}
async function handleDeviceSamples(request, env, nodeId) {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  if (!/^[0-9a-f]{16}$/i.test(nodeId)) return json({ code: "bad_request", message: "invalid node_id" }, 400);
  const url = new URL(request.url);
  const since = Date.now() - rangeMs(url.searchParams.get("range"));
  const rows = await env.DB.prepare(
    `SELECT bucket_ms, online, path_tier, relay_connected, direct_peers, relay_peers,
            avg_rtt_ms, p95_rtt_ms, tx_bytes, rx_bytes
     FROM device_samples WHERE node_id=?1 AND bucket_ms>=?2
     ORDER BY bucket_ms DESC LIMIT ${MAX_SAMPLE_ROWS}`
  ).bind(nodeId, since).all();
  return json({
    nodeId,
    samples: (rows.results || []).reverse().map((row) => ({
      ts: Number(row.bucket_ms || 0),
      online: Number(row.online || 0) === 1,
      pathTier: row.path_tier ?? "unknown",
      relayConnected: Number(row.relay_connected || 0) === 1,
      directPeers: Number(row.direct_peers || 0),
      relayPeers: Number(row.relay_peers || 0),
      avgRttMs: row.avg_rtt_ms == null ? null : Number(row.avg_rtt_ms),
      p95RttMs: row.p95_rtt_ms == null ? null : Number(row.p95_rtt_ms),
      txBytes: Number(row.tx_bytes || 0),
      rxBytes: Number(row.rx_bytes || 0)
    })),
    generatedAtMs: Date.now()
  });
}
async function handleDeviceDetail(request, env, nodeId) {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  if (!/^[0-9a-f]{16}$/i.test(nodeId)) return json({ code: "bad_request", message: "invalid node_id" }, 400);
  const row = await env.DB.prepare(
    `SELECT node_id, alias, virtual_ipv4, version, last_ip, online, last_seen_ms, first_seen_ms,
            path_tier, relay_connected, direct_peers, relay_peers, total_peers, avg_rtt_ms,
            p95_rtt_ms, tx_bytes, rx_bytes, uptime_s
     FROM devices WHERE node_id=?1`
  ).bind(nodeId).first();
  if (!row) return json({ code: "not_found", message: "device not found" }, 404);
  return json({ device: publicDevice(row, Date.now()) });
}
function handleHealth(env) {
  const official = isOfficialOnly(env);
  if (official) {
    const perConnection = limitsFromEnv(env);
    const room = roomLimitsFromEnv(env);
    const broadcast = broadcastLimitsFromEnv(env);
    return json({
      ok: true,
      service: "mobihop-edge-relay",
      mode: "official",
      version: env.EDGE_VERSION || EDGE_VERSION,
      apiVersion: 1,
      timeMs: Date.now(),
      features: {
        dashboard: false,
        cookieAuth: false,
        csrf: false,
        deviceSamples: false,
        retention: false,
        signalingOnly: true
      },
      limits: {
        maxPeers: maxPeersFromEnv(env),
        ...perConnection,
        roomMaxBytes: room.maxBytes,
        roomMaxPackets: room.maxPackets,
        broadcastMaxPackets: broadcast.maxPackets
      }
    });
  }
  return json({
    ok: true,
    service: "mobihop-edge-relay",
    version: env.EDGE_VERSION || EDGE_VERSION,
    apiVersion: 1,
    timeMs: Date.now(),
    features: {
      dashboard: true,
      cookieAuth: true,
      csrf: true,
      deviceSamples: true,
      retention: true,
      signalingOnly: isSignalingOnly(env)
    },
    limits: {
      maxPeers: maxPeersFromEnv(env),
      ...limitsFromEnv(env),
      staleAfterMs: STALE_MS
    },
    retention: {
      sampleDays: SAMPLE_RETENTION_DAYS,
      offlineDeviceDays: OFFLINE_DEVICE_RETENTION_DAYS,
      sessionMs: SESSION_RETENTION_MS
    }
  });
}
async function handleOfficialManifest(env) {
  const kv = env.OFFICIAL_MANIFEST;
  if (!kv) {
    return json({ code: "not_found", message: "official manifest not configured" }, 404);
  }
  try {
    const text = await kv.get("official-edge-ips.json", "text");
    if (typeof text !== "string" || text.trim() === "") {
      return json({ code: "not_found", message: "official manifest not published" }, 404);
    }
    return new Response(text, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300"
      }
    });
  } catch {
    return json({ code: "internal", message: "official manifest unavailable" }, 503);
  }
}
async function runRetention(env, now = Date.now()) {
  const deleted = { sessions: 0, samples: 0, devices: 0, authAttempts: 0 };
  const sessionCutoff = now - SESSION_EXPIRED_GRACE_MS;
  try {
    const res = await env.DB.prepare("DELETE FROM sessions WHERE expires_at_ms < ?1").bind(sessionCutoff).run();
    deleted.sessions = Number(res?.meta?.changes ?? 0);
  } catch {
  }
  const sampleCutoff = now - SAMPLE_RETENTION_DAYS * 24 * 60 * 60 * 1e3;
  try {
    const res = await env.DB.prepare("DELETE FROM device_samples WHERE bucket_ms < ?1").bind(sampleCutoff).run();
    deleted.samples = Number(res?.meta?.changes ?? 0);
  } catch {
  }
  if (OFFLINE_DEVICE_RETENTION_DAYS > 0) {
    const deviceCutoff = now - OFFLINE_DEVICE_RETENTION_DAYS * 24 * 60 * 60 * 1e3;
    try {
      const res = await env.DB.prepare(
        "DELETE FROM devices WHERE last_seen_ms < ?1 AND online=0"
      ).bind(deviceCutoff).run();
      deleted.devices = Number(res?.meta?.changes ?? 0);
    } catch {
    }
  }
  try {
    const res = await env.DB.prepare("DELETE FROM auth_attempts WHERE window_start_ms < ?1").bind(now - 36e5).run();
    deleted.authAttempts = Number(res?.meta?.changes ?? 0);
  } catch {
  }
  return deleted;
}
async function handleMeshFetch(request, env) {
  const target = validatedTarget(request);
  if (!target || !validateNetworkHash(target.hash)) {
    return new Response("MobiHop edge relay: invalid /mesh/<network_hash> or peer_id", { status: 400 });
  }
  if (!allowRate(`mesh-connect:${clientIp(request)}`, 120, 6e4)) {
    return new Response("too many connection attempts", {
      status: 429,
      headers: { "Retry-After": "60", "Cache-Control": "no-store" }
    });
  }
  const stub = env.MESH_ROOM.get(env.MESH_ROOM.idFromName(target.hash));
  return stub.fetch(request);
}
var index_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    const official = isOfficialOnly(env);
    try {
      if (official) {
        if (path === "/health" && method === "GET") {
          return handleHealth(env);
        }
        if (path === "/official-edge-ips.json" && method === "GET") {
          return await handleOfficialManifest(env);
        }
        if (path.startsWith("/mesh/") && method === "GET" && isWebSocketUpgrade(request)) {
          return await handleMeshFetch(request, env);
        }
        return new Response("Not Found", {
          status: 404,
          headers: { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" }
        });
      }
      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { Allow: "GET, POST, OPTIONS", ...SECURITY_HEADERS }
        });
      }
      if (path === "/health" && method === "GET") {
        return handleHealth(env);
      }
      if (path === "/official-edge-ips.json" && method === "GET") {
        return await handleOfficialManifest(env);
      }
      if (path === "/" && method === "GET" && !isWebSocketUpgrade(request)) {
        const nonce = randomHex(16);
        return html(dashboard_default.replaceAll("__CSP_NONCE__", nonce), nonce);
      }
      if (path === "/auth/status" && method === "GET") return await handleAuthStatus(request, env);
      if (path === "/auth/setup" && method === "POST") return await handleAuthSetup(request, env);
      if (path === "/auth/reset" && method === "POST") return await handleAuthReset(request, env);
      if (path === "/auth/login" && method === "POST") return await handleAuthLogin(request, env);
      if (path === "/auth/token" && method === "POST") return await handleAuthToken(request, env);
      if (path === "/auth/logout" && method === "POST") return await handleAuthLogout(request, env);
      if (path === "/auth/change-password" && method === "POST") {
        return await handleAuthChangePassword(request, env);
      }
      if (path === "/heartbeat" && method === "POST") return await handleHeartbeat(request, env);
      if (path === "/devices" && method === "GET") return await handleDevices(request, env);
      if (path === "/api/v1/overview" && method === "GET") return await handleOverview(request, env);
      if (path === "/api/v1/devices" && method === "GET") return await handleDevicesApi(request, env);
      if (path.startsWith("/api/v1/devices/") && method === "GET") {
        const rest = path.slice("/api/v1/devices/".length);
        if (rest.endsWith("/samples")) {
          return await handleDeviceSamples(request, env, rest.slice(0, -"/samples".length));
        }
        return await handleDeviceDetail(request, env, rest);
      }
      if (!path.startsWith("/mesh/") || method !== "GET" || !isWebSocketUpgrade(request)) {
        return new Response("MobiHop edge relay: WebSocket upgrade required", { status: 426 });
      }
      return await handleMeshFetch(request, env);
    } catch (error) {
      const requestId = randomHex(6);
      console.error(
        `[mh-edge] http_error id=${requestId} method=${method} path=${path} type=${error instanceof Error ? error.name : "unknown"}`
      );
      return json({ code: "internal", message: "internal server error", requestId }, 500);
    }
  },
  /**
   * Cron 定时触发：执行保留策略清理。
   *
   * 由 wrangler.toml 的 `[triggers] crons = ["17 3 * * *"]` 驱动（UTC 每日 03:17）。
   * 清理失败只记日志，绝不影响 Worker 其他请求。
   */
  async scheduled(_event, env, ctx) {
    if (isOfficialOnly(env)) return;
    ctx.waitUntil(
      (async () => {
        try {
          const deleted = await runRetention(env);
          console.log(
            `[mh-edge] retention sessions=${deleted.sessions} samples=${deleted.samples} devices=${deleted.devices} auth_attempts=${deleted.authAttempts}`
          );
        } catch (error) {
          console.error(
            `[mh-edge] retention_failed type=${error instanceof Error ? error.name : "unknown"}`
          );
        }
      })()
    );
  }
};
var MeshRoom = class {
  state;
  limits;
  maxPeers;
  /** 官方盲中继纯信令模式：丢弃 Data / AgentRpcStream / RelayMgmt。 */
  signalingOnly;
  /** 官方模式关闭高频常规日志，仅保留汇总异常。 */
  quiet;
  /** 房间级聚合滑动窗口（所有发送方共享）。 */
  roomWindow;
  /** 广播帧独立限速（房间级）。 */
  broadcastWindow;
  /** peer_id → 滑动窗口（Hibernation 后重置）。 */
  windows = /* @__PURE__ */ new Map();
  /** 内存索引：peer_id → 唯一活跃 socket（Hibernation 唤醒后按 tags 重建）。 */
  sockets = /* @__PURE__ */ new Map();
  socketPeers = /* @__PURE__ */ new Map();
  peers = /* @__PURE__ */ new Set();
  indexed = false;
  roomHash = "";
  forwarded = 0;
  dropped = 0;
  rateLimited = 0;
  roomRateLimited = 0;
  broadcastRateLimited = 0;
  invalid = 0;
  oversize = 0;
  kicked = 0;
  lastLogAt = 0;
  lastDropLogAt = 0;
  constructor(state, env) {
    this.state = state;
    this.limits = limitsFromEnv(env);
    this.maxPeers = maxPeersFromEnv(env);
    this.signalingOnly = signalingOnlyEnabled(env);
    this.quiet = this.signalingOnly;
    this.roomWindow = new SlidingWindow(roomLimitsFromEnv(env));
    this.broadcastWindow = new SlidingWindow(broadcastLimitsFromEnv(env));
  }
  async fetch(request) {
    if (!isWebSocketUpgrade(request)) {
      return new Response("upgrade required", { status: 426 });
    }
    const target = validatedTarget(request);
    if (!target) {
      return new Response("invalid room / peer_id", { status: 400 });
    }
    if (this.roomHash === "") {
      this.roomHash = target.hash;
    } else if (this.roomHash !== target.hash) {
      return new Response("room mismatch", { status: 400 });
    }
    this.ensureIndex();
    const peerId = target.peerId;
    const existing = this.sockets.get(peerId);
    if (existing) {
      try {
        existing.close(4001, "replaced by newer connection");
      } catch {
      }
      this.remove(existing, peerId);
      this.kicked += 1;
    }
    if (this.peers.size >= this.maxPeers) {
      this.log("room_full", peerId, 0);
      return new Response("room full", { status: 503 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server, [peerId]);
    this.sockets.set(peerId, server);
    this.socketPeers.set(server, peerId);
    this.peers.add(peerId);
    this.windows.set(peerId, new SlidingWindow(this.limits));
    this.log("join", peerId, 0);
    return new Response(null, { status: 101, webSocket: client });
  }
  /** Hibernation 唤醒后，内存索引为空；按 tags 重建一次。 */
  ensureIndex() {
    if (this.indexed) return;
    this.indexed = true;
    for (const ws of this.state.getWebSockets()) {
      const tags = this.state.getTags(ws);
      const peer = tags.find((tag) => validatePeerId(tag));
      if (!peer || this.sockets.has(peer)) continue;
      this.sockets.set(peer, ws);
      this.socketPeers.set(ws, peer);
      this.peers.add(peer);
    }
  }
  /** 一条 WS 二进制消息 = 一个完整 MobiHop 帧（32B 头 + 载荷）。 */
  webSocketMessage(ws, message) {
    this.ensureIndex();
    const sender = this.senderPeerId(ws);
    if (!sender) {
      this.invalid += 1;
      return;
    }
    const currentSocket = this.sockets.get(sender);
    if (currentSocket && currentSocket !== ws) {
      this.invalid += 1;
      return;
    }
    if (!currentSocket) {
      this.sockets.set(sender, ws);
      this.socketPeers.set(ws, sender);
      this.peers.add(sender);
    }
    if (typeof message === "string") {
      this.invalid += 1;
      this.log("drop_invalid", sender, message.length);
      return;
    }
    const bytes = normalizeBinary(message);
    if (bytes === null) {
      this.invalid += 1;
      return;
    }
    const byteLen = bytes.byteLength;
    const nowMs = Date.now();
    const window = this.windows.get(sender) ?? new SlidingWindow(this.limits);
    this.windows.set(sender, window);
    const rate = window.allow(nowMs, byteLen);
    if (!rate.allowed) {
      this.rateLimited += 1;
      this.log(`rate_limited_${rate.reason}`, sender, byteLen);
      return;
    }
    const parsed = parseFrame(bytes);
    if (!parsed.ok) {
      if (parsed.reason === "oversize") {
        this.oversize += 1;
      } else {
        this.invalid += 1;
      }
      this.log(`drop_${parsed.reason}`, sender, byteLen);
      return;
    }
    const decision = decideForward(parsed.frame, sender, this.peers, {
      signalingOnly: this.signalingOnly
    });
    switch (decision.kind) {
      case "drop":
        this.dropped += 1;
        this.log(`drop_${decision.reason}`, sender, byteLen);
        return;
      case "unicast": {
        const roomRate = this.roomWindow.allow(nowMs, byteLen);
        if (!roomRate.allowed) {
          this.roomRateLimited += 1;
          this.log(`rate_limited_room_${roomRate.reason}`, sender, byteLen);
          return;
        }
        const out = prepareForwardFrame(parsed.frame);
        if (this.deliver(decision.target, out)) {
          this.forwarded += 1;
          this.maybeLogStats(sender, byteLen);
        } else {
          this.dropped += 1;
          this.log("drop_target_gone", sender, byteLen);
        }
        return;
      }
      case "broadcast": {
        const broadcastRate = this.broadcastWindow.allow(nowMs, byteLen);
        if (!broadcastRate.allowed) {
          this.broadcastRateLimited += 1;
          this.log(`rate_limited_broadcast_${broadcastRate.reason}`, sender, byteLen);
          return;
        }
        const roomRate = this.roomWindow.allow(nowMs, byteLen);
        if (!roomRate.allowed) {
          this.roomRateLimited += 1;
          this.log(`rate_limited_room_${roomRate.reason}`, sender, byteLen);
          return;
        }
        const out = prepareForwardFrame(parsed.frame);
        let sent = 0;
        for (const [target, targetWs] of this.sockets) {
          if (target === sender) continue;
          if (this.deliverSocket(target, targetWs, out)) sent += 1;
        }
        this.forwarded += sent;
        if (sent === 0) this.dropped += 1;
        this.maybeLogStats(sender, byteLen);
        return;
      }
    }
  }
  webSocketClose(ws, code, reason, _wasClean) {
    const peer = this.senderPeerId(ws);
    if (peer) {
      this.remove(ws, peer);
      this.log("close", peer, reason.length);
      try {
        ws.close(code === 4001 ? 4001 : 1e3, code === 4001 ? "replaced" : "closed");
      } catch {
      }
    }
  }
  webSocketError(ws, error) {
    const peer = this.senderPeerId(ws);
    if (peer) this.remove(ws, peer);
    this.invalid += 1;
    this.log("error", peer ?? "unknown", 0);
    void error;
    try {
      ws.close(1011, "websocket error");
    } catch {
    }
  }
  senderPeerId(ws) {
    const indexed = this.socketPeers.get(ws);
    if (indexed) return indexed;
    const tags = this.state.getTags(ws);
    const tag = tags.find((candidate) => validatePeerId(candidate));
    if (tag) this.socketPeers.set(ws, tag);
    return tag ?? null;
  }
  remove(ws, peer) {
    this.socketPeers.delete(ws);
    if (this.sockets.get(peer) !== ws) return;
    this.sockets.delete(peer);
    this.peers.delete(peer);
    this.windows.delete(peer);
  }
  deliver(target, frame) {
    const ws = this.sockets.get(target);
    return ws ? this.deliverSocket(target, ws, frame) : false;
  }
  deliverSocket(target, ws, frame) {
    const buffered = ws.bufferedAmount ?? 0;
    if (buffered > SLOW_PEER_BUFFERED_BYTES) {
      try {
        ws.close(1013, "slow peer");
      } catch {
      }
      this.remove(ws, target);
      this.log("drop_slow_peer", target, 0);
      return false;
    }
    try {
      ws.send(frame);
      return true;
    } catch {
      this.remove(ws, target);
      return false;
    }
  }
  /** 日志只允许 room 前 4 字符 + peer_id + 包长（绝不打印载荷 / 完整 hash）。 */
  log(event, peerId, byteLen) {
    if (this.quiet) return;
    const now = Date.now();
    if (event.startsWith("drop_") || event.startsWith("rate_limited")) {
      if (now - this.lastDropLogAt < 1e3) {
        return;
      }
      this.lastDropLogAt = now;
    }
    console.log(
      `[mh-edge] evt=${event} room=${roomLogPrefix(this.roomHash)} peer=${peerId} bytes=${byteLen}`
    );
  }
  /** 每 500 个转发包输出一次计数（避免逐包日志造成费用与噪音）。 */
  maybeLogStats(peerId, byteLen) {
    const now = Date.now();
    if (this.quiet) {
      const anomalies = this.dropped + this.rateLimited + this.roomRateLimited + this.broadcastRateLimited + this.invalid + this.oversize;
      if (anomalies === 0 || now - this.lastLogAt < 3e4) return;
      this.lastLogAt = now;
      console.warn(
        `[mh-edge] summary room=${roomLogPrefix(this.roomHash)} forwarded=${this.forwarded} dropped=${this.dropped} rate_limited=${this.rateLimited} room_limited=${this.roomRateLimited} broadcast_limited=${this.broadcastRateLimited} invalid=${this.invalid} oversize=${this.oversize} kicked=${this.kicked}`
      );
      return;
    }
    if (this.forwarded % 500 !== 0 || now - this.lastLogAt < 1e3) {
      return;
    }
    this.lastLogAt = now;
    console.log(
      `[mh-edge] stats room=${roomLogPrefix(this.roomHash)} peer=${peerId} bytes=${byteLen} forwarded=${this.forwarded} dropped=${this.dropped} rate_limited=${this.rateLimited} invalid=${this.invalid} oversize=${this.oversize} kicked=${this.kicked}`
    );
  }
};
function normalizeBinary(message) {
  if (message instanceof ArrayBuffer) {
    return new Uint8Array(message);
  }
  if (ArrayBuffer.isView(message)) {
    const view = message;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  return null;
}
var WIRE_FRAME_LIMIT = MAX_WIRE_FRAME;
export {
  MeshRoom,
  WIRE_FRAME_LIMIT,
  index_default as default,
  isOfficialOnly,
  isSignalingOnly,
  resetRateLimits,
  runRetention
};
