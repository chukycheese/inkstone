import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, ClipboardPaste, Loader2 } from 'lucide-react';
import { cn } from '../../lib/cn';
import { captureFromClipboard, captureText, extractUrl, type ClipboardCaptureOutcome } from '../../lib/capture';
import { t } from '../../lib/i18n';
import { Modal, Tooltip } from '../../components/overlay';
import { Textarea } from '../../components/form';
import { Button } from '../../components/primitives';

type CaptureNoticeTone = 'success' | 'warning' | 'danger';

interface CaptureNotice {
    tone: CaptureNoticeTone;
    label: string;
}

const NOTICE_DURATION_MS = 2_400;

function noticeForOutcome(outcome: ClipboardCaptureOutcome): CaptureNotice {
    switch (outcome.status) {
        case 'captured':
            return { tone: 'success', label: t('capture.captured') };
        case 'no-url':
            return { tone: 'warning', label: t('capture.no_link_in_clipboard') };
        default:
            return { tone: 'danger', label: t('capture.capture_failed') };
    }
}

export function CaptureButton({ mobile = false }: {
    mobile?: boolean;
}) {
    const [capturing, setCapturing] = useState(false);
    const [notice, setNotice] = useState<CaptureNotice | null>(null);
    const [manualOpen, setManualOpen] = useState(false);
    const [manualReason, setManualReason] = useState<'unavailable' | 'empty'>('unavailable');
    const [manualText, setManualText] = useState('');
    const [manualBusy, setManualBusy] = useState(false);
    const [manualError, setManualError] = useState<string | null>(null);
    const timerRef = useRef(0);

    useEffect(() => () => window.clearTimeout(timerRef.current), []);

    const showNotice = useCallback((next: CaptureNotice) => {
        window.clearTimeout(timerRef.current);
        setNotice(next);
        timerRef.current = window.setTimeout(() => setNotice(null), NOTICE_DURATION_MS);
    }, []);

    const run = useCallback(() => {
        if (capturing)
            return;
        window.clearTimeout(timerRef.current);
        setNotice(null);
        setCapturing(true);
        void captureFromClipboard()
            .then((outcome) => {
                if (outcome.status === 'needs-manual') {
                    setManualReason(outcome.reason ?? 'unavailable');
                    setManualText('');
                    setManualError(null);
                    setManualOpen(true);
                    return;
                }
                showNotice(noticeForOutcome(outcome));
            })
            .catch(() => showNotice({ tone: 'danger', label: t('capture.capture_failed') }))
            .finally(() => setCapturing(false));
    }, [capturing, showNotice]);

    const closeManual = useCallback(() => {
        if (manualBusy)
            return;
        setManualOpen(false);
        setManualError(null);
    }, [manualBusy]);

    const submitManual = useCallback(() => {
        if (manualBusy)
            return;
        if (!extractUrl(manualText)) {
            setManualError(t('capture.no_link_in_clipboard'));
            return;
        }
        setManualBusy(true);
        setManualError(null);
        void captureText(manualText)
            .then((outcome) => {
                if (outcome.status === 'captured') {
                    setManualOpen(false);
                    setManualText('');
                    showNotice(noticeForOutcome(outcome));
                }
                else if (outcome.status === 'no-url') {
                    setManualError(t('capture.no_link_in_clipboard'));
                }
                else if (outcome.status === 'failed') {
                    setManualError(t('capture.capture_failed'));
                }
            })
            .catch(() => setManualError(t('capture.capture_failed')))
            .finally(() => setManualBusy(false));
    }, [manualBusy, manualText, showNotice]);

    const iconSize = mobile ? 18 : 14;
    const iconClass = cn(
        'shrink-0',
        capturing && 'animate-[ink-spin_.7s_linear_infinite]',
        !capturing && notice?.tone === 'success' && 'text-[var(--success)]',
        !capturing && notice?.tone === 'warning' && 'text-[var(--warning)]',
        !capturing && notice?.tone === 'danger' && 'text-[var(--danger)]',
    );
    const icon = capturing
        ? <Loader2 size={iconSize} className={iconClass}/>
        : notice?.tone === 'success'
            ? <Check size={iconSize} className={iconClass}/>
            : notice
                ? <AlertTriangle size={iconSize} className={iconClass}/>
                : <ClipboardPaste size={iconSize} className={iconClass}/>;
    const tooltipLabel = notice?.label ?? t('capture.capture_from_clipboard');

    return (<>
      <Tooltip label={tooltipLabel}>
        <span className={cn('relative inline-flex shrink-0', mobile && 'mobile-library-capture')}>
          <button type="button" aria-label={t('capture.capture_from_clipboard')} aria-busy={capturing} disabled={capturing} onClick={run} className={cn('inline-flex shrink-0 items-center justify-center gap-1 rounded-[var(--r-md)] border', 'bg-[var(--accent-soft)] text-[var(--accent)]', 'border-[color-mix(in_oklab,var(--accent)_32%,transparent)]', 'transition-[background-color,border-color,color,transform] duration-[var(--dur-fast)] ease-[var(--ease-out)]', 'hover:border-[var(--accent)] hover:bg-[color-mix(in_oklab,var(--accent)_20%,transparent)]', 'active:scale-[0.96] disabled:pointer-events-none disabled:opacity-60', 'focus-visible:shadow-[0_0_0_3px_var(--accent-ring)] focus-visible:outline-none', mobile ? 'h-11 min-w-11 rounded-[12px] px-3 text-[13px] font-semibold' : 'h-6 px-2 text-[11.5px] leading-none font-medium')}>
            {icon}
            <span>{t('capture.paste')}</span>
          </button>
          {mobile && notice && (<span role="status" aria-live="polite" className="anim-fade pointer-events-none absolute top-full right-0 z-30 mt-1.5 rounded-[var(--r-sm)] border border-[var(--border-default)] bg-[var(--bg-overlay)] px-2 py-1 text-[11px] font-medium whitespace-nowrap text-[var(--text-primary)] shadow-[var(--shadow-pop)]">
              {notice.label}
            </span>)}
          {!mobile && (<span role="status" aria-live="polite" className="sr-only">{notice?.label ?? ''}</span>)}
        </span>
      </Tooltip>

      <Modal open={manualOpen} onClose={closeManual} title={manualReason === 'unavailable' ? t('capture.clipboard_unavailable') : t('capture.manual_title')} description={manualReason === 'unavailable' ? t('capture.clipboard_unavailable_hint') : t('capture.manual_description')} width={460} footer={<>
          <Button variant="secondary" size="sm" disabled={manualBusy} onClick={closeManual}>{t('common.cancel')}</Button>
          <Button variant="primary" size="sm" loading={manualBusy} disabled={!manualText.trim()} onClick={submitManual}>{t('capture.manual_submit')}</Button>
        </>}>
        <Textarea data-autofocus autoFocus rows={3} value={manualText} onChange={(event) => {
            setManualText(event.target.value);
            if (manualError)
                setManualError(null);
        }} onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                submitManual();
            }
        }} aria-label={t('capture.manual_title')} aria-invalid={manualError ? true : undefined} className={manualError ? 'border-[var(--danger)]' : undefined} placeholder={t('capture.manual_placeholder')}/>
        {manualError && (<p role="alert" className="mt-2 text-[11.5px] text-[var(--danger)]">
            {manualError}
          </p>)}
      </Modal>
    </>);
}
