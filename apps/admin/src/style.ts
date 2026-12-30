export const styles = `
.snapshot-frame{width:100%;height:min(55vh,540px);border:1px solid var(--line);border-radius:8px}
* {
  box-sizing: border-box;
}
[hidden] {
  display: none !important;
}
:root {
  --line: color-mix(in srgb, var(--mote-border) 62%, var(--mote-bg));
  --faint: var(--mote-pre-bg);
  --success: #138465;
  --star: #c08110;
}
@media (prefers-color-scheme: dark) {
  :root {
    --success: #51caa3;
    --star: #ffc356;
  }
}
body {
  font-size: 14px;
  -webkit-font-smoothing: antialiased;
}
button,
input,
textarea,
select {
  font: inherit;
  color: inherit;
}
button,
select {
  cursor: pointer;
}
button {
  border: 0;
  background: none;
  padding: 0;
}
button:disabled {
  cursor: default;
  opacity: 0.45;
}
button:not(:disabled):hover,
.action:not(:disabled):hover {
  background: var(--faint);
  color: var(--mote-fg);
}
button:focus-visible,
input:focus-visible,
select:focus-visible,
textarea:focus-visible {
  outline: 2px solid var(--mote-accent);
  outline-offset: 2px;
}
button,
a,
input,
select,
textarea {
  border-radius: 8px;
}
svg {
  display: block;
  flex-shrink: 0;
}
.wrap {
  width: min(1100px, calc(100% - 96px));
  margin: auto;
}
header {
  border-bottom: 1px solid var(--line);
}
.bar,
.heading,
.toolbar,
footer,
.between {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
}
.bar {
  height: 68px;
}
.inline,
.brand,
.search,
.tabs,
.tools,
.title,
.status,
.filter,
.notice,
.state {
  display: flex;
  align-items: center;
}
.brand {
  gap: 9px;
  font-size: 21px;
  font-weight: 720;
  letter-spacing: -0.7px;
}
.brand > svg {
  width: 29px;
  height: 29px;
}
.brand span {
  font-size: 14px;
  font-weight: 500;
  color: var(--mote-muted);
  letter-spacing: 0;
  margin-left: 5px;
  display: flex;
  align-items: center;
  gap: 13px;
}
.brand span:before {
  content: '';
  height: 16px;
  width: 1px;
  transform: rotate(16deg);
  background: var(--mote-border);
}
.inline,
.status,
.filter {
  gap: 7px;
}
.muted,
.status,
.filter,
.thead,
footer {
  color: var(--mote-muted);
  font-size: 13px;
}
.heading {
  margin: 47px 0 21px;
}
h1,
h2,
h3,
p {
  margin: 0;
}
h1 {
  font-size: 28px;
  letter-spacing: -1px;
  line-height: 1.35;
  font-weight: 680;
}
.search {
  border: 1px solid var(--mote-border);
  border-radius: 10px;
  gap: 9px;
  padding: 0 12px;
  width: min(360px, 50%);
  color: var(--mote-muted);
}
.search:focus-within {
  border-color: var(--mote-accent);
  box-shadow: 0 0 0 3px var(--mote-tint);
}
.search input {
  height: 40px;
  flex: 1;
  min-width: 0;
  outline: 0;
  color: var(--mote-fg);
  background: none;
  padding: 0;
  border: 0;
}
kbd {
  font-size: 12px;
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 0 6px;
}
.toolbar {
  flex-wrap: wrap;
  border-bottom: 1px solid var(--line);
  margin-bottom: 20px;
}
.tabs {
  gap: 28px;
}
.tabs button {
  position: relative;
  height: 48px;
  border-radius: 0;
  color: var(--mote-muted);
  font-weight: 500;
}
.tabs button:not(:disabled):hover {
  background: none;
}
.tabs button[aria-pressed='true'] {
  color: var(--mote-fg);
  font-weight: 650;
}
.tabs button[aria-pressed='true']:after {
  position: absolute;
  bottom: -1px;
  height: 2px;
  left: 0;
  right: 0;
  content: '';
  background: var(--mote-brand);
  border-radius: 2px;
}
.filter {
  position: relative;
}
select {
  background: var(--mote-bg);
  color: var(--mote-fg);
  border: 0;
  padding: 6px 22px 6px 8px;
  appearance: none;
}
.filter svg {
  position: absolute;
  right: 3px;
  pointer-events: none;
}
.list {
  border: 1px solid var(--line);
  border-radius: 14px;
  overflow: hidden;
}
.row,
.thead {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 146px 100px 100px 110px;
  gap: 14px;
  align-items: center;
  padding: 0 22px;
}
.thead {
  background: var(--faint);
  height: 40px;
  font-size: 12px;
  font-weight: 500;
}
.row {
  min-height: 82px;
  padding-block: 14px;
  border-top: 1px solid var(--line);
}
.row:hover {
  background: color-mix(in srgb, var(--faint) 48%, transparent);
}
.title {
  gap: 14px;
  min-width: 0;
}
.docicon {
  background: var(--mote-tint);
  color: var(--mote-accent);
  border-radius: 10px;
  display: grid;
  place-items: center;
  width: 38px;
  height: 42px;
  flex: none;
}
.info {
  min-width: 0;
  flex: 1;
}
.info a,
.info strong {
  font-weight: 580;
  font-size: 15px;
  display: block;
  color: var(--mote-fg);
  text-decoration: none;
}
.truncate,
.info a,
.info strong {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.info a:hover {
  color: var(--mote-accent);
}
.address {
  margin-top: 3px;
  font-size: 12px;
  letter-spacing: 0;
  color: var(--mote-muted);
  font-family: ui-monospace, monospace;
}
.date,
.bytes,
.state {
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.date small {
  display: block;
  color: var(--mote-muted);
  font-size: 12px;
}
.state {
  gap: 7px;
  color: var(--success);
  font-weight: 500;
}
.state:before {
  content: '';
  background: currentColor;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}
.disabled {
  color: var(--mote-muted);
}
.deleting,
.danger {
  color: var(--mote-accent);
}
.tools {
  justify-content: flex-end;
  gap: 3px;
}
.action {
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  color: var(--mote-muted);
}
.action.marked,
.action.marked:hover {
  color: var(--star);
}
.marked svg {
  fill: currentColor;
}
.end {
  text-align: right;
  padding-right: 8px;
}
footer {
  margin: 18px 0 42px;
}
.btn {
  padding: 7px 14px;
  min-height: 36px;
  border: 1px solid var(--mote-border);
  font-weight: 500;
  background: var(--mote-bg);
}
.primary {
  color: var(--mote-bg);
  background: var(--mote-fg);
  border-color: var(--mote-fg);
}
.primary:not(:disabled):hover {
  color: var(--mote-bg);
  background: color-mix(in srgb, var(--mote-fg) 80%, var(--mote-bg));
}
#confirm {
  background: var(--mote-accent-strong);
  color: var(--mote-on-accent);
  border-color: var(--mote-accent-strong);
}
.empty {
  padding: 70px 16px;
  display: grid;
  justify-items: center;
  gap: 10px;
  text-align: center;
  border-top: 1px solid var(--line);
}
.empty h3 {
  font-size: 17px;
}
.empty svg {
  color: var(--mote-muted);
  margin-bottom: 6px;
}
.notice {
  padding: 10px 15px;
  gap: 10px;
  background: var(--faint);
  border-radius: 8px;
  margin-bottom: 16px;
}
dialog {
  width: min(480px, calc(100% - 28px));
  max-height: 90dvh;
  border: none;
  padding: 24px;
  border-radius: 16px;
  background: var(--mote-bg);
  color: inherit;
  box-shadow: var(--mote-shadow-pop);
  overflow: auto;
}
dialog::backdrop {
  background: var(--mote-scrim);
}
dialog h2 {
  font-size: 19px;
}
dialog label {
  display: grid;
  gap: 6px;
  margin-top: 17px;
  font-weight: 550;
}
dialog input,
textarea {
  width: 100%;
  background: transparent;
  border: 1px solid var(--mote-border);
  padding: 9px 10px;
  font-weight: 400;
}
textarea {
  resize: vertical;
  min-height: 78px;
}
dialog p {
  margin-top: 10px;
  overflow-wrap: anywhere;
}
#operations .between { flex-wrap: wrap; gap: 10px; }
#operations span { flex: 1 1 200px; }
dialog .between {
  flex-wrap: wrap;
  gap: 10px;
}
.controls {
  padding-top: 18px;
}
#actions {
  border-top: 1px solid var(--line);
  margin-top: 20px;
}
#actions button {
  padding: 6px 8px;
}
#feedback {
  position: fixed;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  border-radius: 10px;
  background: var(--mote-fg);
  color: var(--mote-bg);
  padding: 11px 18px;
  box-shadow: var(--mote-shadow-pop);
  width: max-content;
  max-width: 92vw;
}
#feedback:empty {
  display: none;
}
#shareLinks {
  padding: 14px 0;
  margin-top: 14px;
  border-block: 1px solid var(--line);
}
#shareLinks h3 { font-size: 15px; }
#shareLinks p { margin-top: 6px; }
#shareLinks p:empty { display: none; }
#shareActions .danger { padding: 6px 8px; }
#shareUntil, #until { margin-top: 8px; }
#protection select {
  appearance: auto;
  font-weight: 400;
  border: 1px solid var(--mote-border);
  padding: 9px 10px;
}
#protection .inline, #shareReceipt .inline { flex-wrap:wrap; gap:8px }
#protection,
#domains {
  margin-top: 16px;
  padding: 12px 0;
  border-block: 1px solid var(--line);
}
#protection summary, #domains summary {
  cursor: pointer;
  font-weight: 600;
}
#domains .between, #domains .inline {
  margin-top: 10px;
}
#domains .address {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}
#domains input {
  min-width: 0;
  flex: 1;
}
#suffix {
  max-width: 55%;
  overflow-wrap: anywhere;
}
#history, #drafts {
  margin-top: 20px;
}
#history h3, #drafts h3 {
  font-size: 15px;
}
.version {
  padding: 12px 0;
  border-bottom: 1px solid var(--line);
}
.version .inline {
  gap: 14px;
  flex-wrap: wrap;
}
.version button, .version a {
  padding-block: 4px;
}
.version a {
  color: var(--mote-accent);
}
.version .muted {
  margin-top: 4px;
}
#moreVersions, #moreDrafts {
  margin-top: 12px;
}
@media (max-width: 880px) {
  .wrap {
    width: calc(100% - 48px);
  }
  .row,
  .thead {
    grid-template-columns: minmax(0, 1fr) 105px 76px 106px;
    padding-inline: 15px;
  }
  .bytes {
    display: none;
  }
}
@media (max-width: 680px) {
  .wrap {
    width: calc(100% - 32px);
  }
  .bar {
    height: 58px;
  }
  .heading {
    margin: 26px 0 10px;
    display: grid;
    gap: 15px;
    grid-template-columns: minmax(0, 1fr);
  }
  h1 {
    font-size: 25px;
  }
  .search {
    width: 100%;
  }
  kbd,
  .thead,
  .docicon,
  .date small {
    display: none;
  }
  .toolbar {
    gap: 6px;
    padding-bottom: 8px;
    margin-bottom: 0;
  }
  .tabs {
    gap: 20px;
  }
  .filter select {
    padding-left: 0;
    font-size: 13px;
  }
  .list {
    border: 0;
    border-radius: 0;
  }
  .row {
    grid-template-columns: 1fr auto;
    grid-template-areas: 'title tools' 'details details';
    gap: 6px 4px;
    padding: 16px 0;
  }
  .row:first-child {
    border-top: 0;
  }
  .title {
    grid-area: title;
  }
  .info a,
  .info strong {
    font-size: 14px;
  }
  .tools {
    grid-area: tools;
    gap: 1px;
  }
  .tools .action {
    width: 32px;
    height: 38px;
  }
  .date {
    grid-area: details;
    color: var(--mote-muted);
    font-size: 12px;
  }
  .state {
    grid-area: details;
    justify-self: end;
    font-size: 12px;
  }
  .bytes {
    grid-area: details;
    display: block;
    padding-left: 92px;
    color: var(--mote-muted);
    font-size: 12px;
    justify-self: start;
  }
  footer {
    border-top: 1px solid var(--line);
    padding-top: 14px;
    margin-top: 0;
  }
  dialog {
    padding: 18px;
  }
  .brand span {
    font-size: 13px;
  }
}
`;
