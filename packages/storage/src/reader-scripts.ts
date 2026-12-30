// Only fixed first-party code belongs here. Keep credentials in the form fields.
export const SHARE_ENTRY_SCRIPT = `{
 const value=location.hash.slice(1);
 history.replaceState(null,'','/s');
 if(/^[0-9a-f]{64}$/.test(value)){
 const f=document.forms[0];f.elements.secret.value=value;f.submit();
 }else{document.body.textContent='链接无效或已过期，请联系分享者。'}
 }`;

export const SITE_HANDOFF_SCRIPT = 'document.forms[0].submit()';
