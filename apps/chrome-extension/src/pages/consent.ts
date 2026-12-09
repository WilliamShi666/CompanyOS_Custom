import { $, rpc } from './rpc';
import { hydrateI18n, t } from '../lib/i18n';

hydrateI18n();

const id = new URL(location.href).searchParams.get('id') ?? '';
rpc<{ sessionTitle: string; projectName: string; chrome: string } | undefined>({ kortix: 'consent-info', attachmentId: id }).then((i) => {
  if (!i) return window.close();
  $('title').textContent = t('consentHeadingChrome', [i.chrome]);
  $('body').textContent = t('consentBody', [i.sessionTitle, i.projectName]);
  $('body').title = $('body').textContent;
});
for (const d of ['deny', 'session', 'project'] as const) {
  $(d).onclick = () => void rpc({ kortix: 'consent', attachmentId: id, decision: d });
}
