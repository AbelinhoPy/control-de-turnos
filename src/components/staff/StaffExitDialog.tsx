'use client';

import { useEffect, useState } from 'react';
import { getCurrentDateAsuncion, getMonthStartEnd } from '@/lib/time/timezone';

interface ExitUser {
  id: string;
  name: string;
  email: string;
  baseDailyWage: number;
  isActive: boolean;
}

interface AttendanceRow {
  date: string;
  status: string;
  clockInTime?: string | null;
  clockOutTime?: string | null;
  workedDays: number;
  nightHours: number;
  totalHours: number;
}

const guaranies = (value: number) => 'Gs. ' + value.toLocaleString('es-PY');

export function StaffExitDialog({ user, onClose, onDeactivated }: {
  user: ExitUser;
  onClose: () => void;
  onDeactivated: () => void;
}) {
  const today = getCurrentDateAsuncion();
  const [start, setStart] = useState(() => getMonthStartEnd().startDate);
  const [end, setEnd] = useState(today);
  const [summary, setSummary] = useState<{ key: string; rows: AttendanceRow[]; organization: string; nightRate: number }>();
  const [loadError, setLoadError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [adjustment, setAdjustment] = useState('0');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const validRange = Boolean(start && end && start <= end && end <= today);
  const query = new URLSearchParams({ userId: user.id, startDate: start, endDate: end }).toString();

  useEffect(() => {
    setLoadError('');
    setSubmitError('');
    if (!validRange) return;

    const controller = new AbortController();
    async function load() {
      try {
        const [attendance, profile] = await Promise.all([
          fetch('/api/attendance?' + query, { signal: controller.signal }),
          fetch('/api/auth/me', { signal: controller.signal }),
        ]);
        if (!attendance.ok || !profile.ok) throw new Error('No se pudo consultar la asistencia.');
        const [data, me] = await Promise.all([attendance.json(), profile.json()]);
        if (controller.signal.aborted) return;
        setSummary({ key: query, rows: data.attendances, organization: me.organization.name, nightRate: Number(me.organization.nightSurchargePercent) || 0 });
      } catch {
        if (!controller.signal.aborted) setLoadError('No se pudo consultar la asistencia. Volvé a abrir el cálculo e intentá de nuevo.');
      }
    }
    void load();
    return () => controller.abort();
  }, [query, validRange]);

  const loaded = validRange && summary?.key === query && !loadError ? summary : undefined;
  const rows = loaded?.rows.filter((row) => row.status === 'COMPLETA' && row.clockInTime && row.clockOutTime) || [];
  const pending = loaded?.rows.filter((row) => row.status === 'EN_CURSO' || row.status === 'INCOMPLETA').length || 0;
  const days = rows.reduce((total, row) => total + Number(row.workedDays || 0), 0);
  const nightHours = rows.reduce((total, row) => total + Number(row.nightHours || 0), 0);
  const wage = Number(user.baseDailyWage) || 0;
  const base = Math.round(days * wage);
  const surcharge = Math.round(nightHours * (wage / 8) * ((loaded?.nightRate || 0) / 100));
  const delta = Number(adjustment);
  const total = base + surcharge + delta;
  const ready = Boolean(loaded && Number.isSafeInteger(delta) && Number.isSafeInteger(total) && total >= 0 && (delta === 0 || reason.trim()));

  async function finish(deactivate: boolean) {
    if (!loaded || !ready || busy) return;
    setBusy(true);
    setSubmitError('');
    let deactivated = false;
    try {
      const [{ jsPDF }, { default: autoTable }] = await Promise.all([import('jspdf'), import('jspdf-autotable')]);
      const pdf = new jsPDF();
      pdf.setFontSize(17);
      pdf.text(deactivate ? 'Resumen de pago por baja' : 'Borrador de pago por baja', 14, 20);
      pdf.setFontSize(10);
      pdf.text(loaded.organization, 14, 28, { maxWidth: 182 });
      pdf.text(user.name + ' (' + user.email + ')', 14, 37, { maxWidth: 182 });
      pdf.text('Período revisado: ' + start + ' al ' + end, 14, 46);
      autoTable(pdf, {
        startY: 52,
        head: [['Concepto', 'Detalle']],
        body: [
          ['Días trabajados', String(days)],
          ['Jornal por día', guaranies(wage)],
          ['Subtotal de jornales', guaranies(base)],
          ['Recargo nocturno (' + loaded.nightRate + '%)', guaranies(surcharge)],
          ['Ajuste', guaranies(delta)],
          ...(reason.trim() ? [['Motivo', reason.trim()]] : []),
          ['Total calculado para pago', guaranies(total)],
          ...(pending ? [['Marcaciones pendientes de revisión', String(pending)]] : []),
        ],
        theme: 'striped',
        headStyles: { fillColor: [15, 79, 95] },
      });
      if (rows.length) {
        autoTable(pdf, {
          head: [['Fecha', 'Días', 'Horas trabajadas', 'Horas nocturnas']],
          body: rows.map((row) => [row.date, String(row.workedDays || 0), String(row.totalHours || 0), String(row.nightHours || 0)]),
          headStyles: { fillColor: [15, 79, 95] },
        });
      }
      if (deactivate) {
        const res = await fetch('/api/staff', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'DEACTIVATE', userId: user.id }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'No se pudo dar de baja al funcionario.');
        deactivated = true;
      }
      pdf.save('Resumen-baja-' + end + '.pdf');
      if (deactivated) onDeactivated();
    } catch (error) {
      if (deactivated) {
        alert('La baja se guardó. La descarga del PDF falló. Podés volver a calcularlo desde Personal.');
        onDeactivated();
      } else setSubmitError(error instanceof Error ? error.message : 'No se pudo completar la operación.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/60 p-4">
      <section role="dialog" aria-modal="true" aria-labelledby="staff-exit-title" className="max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto rounded-2xl bg-white p-5 shadow-xl">
        <div>
          <h2 id="staff-exit-title" className="text-lg font-bold">Resumen de pago por baja</h2>
          <p className="text-sm text-slate-600">{user.name}. Seleccioná el período pendiente de pago.</p>
        </div>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <label>Desde<input type="date" value={start} max={end || today} disabled={busy} onChange={(e) => setStart(e.target.value)} className="block w-full rounded-lg border p-2" /></label>
          <label>Hasta<input type="date" value={end} min={start} max={today} disabled={busy} onChange={(e) => setEnd(e.target.value)} className="block w-full rounded-lg border p-2" /></label>
        </div>
        {!validRange && <p role="alert" className="text-sm text-rose-700">Elegí un período válido con fecha final hasta hoy.</p>}
        {loadError && <p role="alert" className="text-sm text-rose-700">{loadError}</p>}
        {validRange && !loaded && !loadError && <p role="status" className="text-sm">Calculando asistencia…</p>}
        {loaded && (
          <>
            <dl className="space-y-1 rounded-xl bg-slate-50 p-3 text-sm">
              <div className="flex justify-between"><dt>Días trabajados</dt><dd>{days}</dd></div>
              <div className="flex justify-between"><dt>Jornales</dt><dd>{guaranies(base)}</dd></div>
              <div className="flex justify-between"><dt>Recargo nocturno</dt><dd>{guaranies(surcharge)}</dd></div>
              <div className="flex justify-between font-bold"><dt>Total para revisar</dt><dd>{guaranies(total)}</dd></div>
            </dl>
            {pending > 0 && <p className="text-sm text-amber-800">Hay {pending} marcaciones incompletas. Revisalas antes de confirmar el total.</p>}
            {wage <= 0 && <p className="text-sm text-amber-800">El funcionario tiene jornal sin configurar. Ingresá el ajuste correspondiente.</p>}
            <label className="block text-sm">Ajuste en guaraníes (positivo o negativo)
              <input type="number" step="1" value={adjustment} disabled={busy} onChange={(e) => setAdjustment(e.target.value)} className="block w-full rounded-lg border p-2" />
            </label>
            <label className="block text-sm">Motivo del ajuste {delta !== 0 && '(obligatorio)'}
              <textarea value={reason} maxLength={400} disabled={busy} onChange={(e) => setReason(e.target.value)} className="block w-full rounded-lg border p-2" />
            </label>
          </>
        )}
        {submitError && <p role="alert" className="text-sm text-rose-700">{submitError}</p>}
        <p className="text-xs text-slate-600">Al confirmar la baja se revoca el acceso del funcionario y se conserva su historial.</p>
        <div className="flex flex-wrap justify-end gap-2 text-sm">
          <button type="button" disabled={busy} onClick={onClose} className="rounded-lg px-3 py-2">Cancelar</button>
          <button type="button" disabled={!ready || busy} onClick={() => void finish(false)} className="rounded-lg border px-3 py-2 disabled:opacity-40">Descargar borrador</button>
          {user.isActive && <button type="button" disabled={!ready || busy} onClick={() => void finish(true)} className="rounded-lg bg-rose-700 px-3 py-2 font-semibold text-white disabled:opacity-40">{busy ? 'Procesando…' : 'Confirmar baja y descargar PDF'}</button>}
        </div>
      </section>
    </div>
  );
}
