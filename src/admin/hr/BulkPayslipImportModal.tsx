import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, Download, FileSpreadsheet, Loader2, Upload, X } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { toast } from '../../components/toast/toast';
import { downloadBlob } from '../../lib/payslipPdf';
import { ErrorBanner } from '../components/ui';
import type { Employee } from './types';
import { formatPayDate, periodLabel, type EmployeeCompensation, type Payslip } from './payslip';
import {
  buildTemplateCsv,
  draftInsertPayload,
  fileExtension,
  matchPdfFiles,
  pdfAttachmentPath,
  readTableFile,
  validateImportTable,
  type PayslipImportRow,
  type PayslipPdfMatch,
} from './payslipImport';

const ACCEPT = '.csv,.xlsx,.xls,.pdf,text/csv,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const ACTION_STYLE: Record<string, string> = {
  create: 'bg-emerald-50 text-emerald-700',
  update: 'bg-blue-50 text-blue-700',
  skip: 'bg-slate-100 text-slate-600',
  error: 'bg-red-50 text-red-600',
};

function money(n: number): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function BulkPayslipImportModal({
  year,
  month,
  employees,
  compensation,
  liveByEmp,
  onClose,
  onDone,
}: {
  year: number;
  month: number;
  employees: Employee[];
  compensation: Record<string, EmployeeCompensation>;
  liveByEmp: Map<string, Payslip>;
  onClose: () => void;
  onDone: () => void | Promise<void>;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [rows, setRows] = useState<PayslipImportRow[]>([]);
  const [pdfs, setPdfs] = useState<PayslipPdfMatch[]>([]);
  const [fileErrors, setFileErrors] = useState<string[]>([]);
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !importing) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, importing]);

  const ctx = useMemo(
    () => ({ employees, compensation, liveByEmp, year, month }),
    [employees, compensation, liveByEmp, year, month],
  );

  const processFiles = async (picked: File[]) => {
    setParsing(true);
    setFileErrors([]);
    const errors: string[] = [];
    const nextRows: PayslipImportRow[] = [];
    const pdfFiles: File[] = [];

    for (const file of picked) {
      const ext = fileExtension(file.name);
      if (ext === 'pdf') {
        pdfFiles.push(file);
        continue;
      }
      try {
        const table = await readTableFile(file);
        const result = validateImportTable(table, ctx);
        if (result.fatal) errors.push(`${file.name}: ${result.fatal}`);
        else nextRows.push(...result.rows);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : `${file.name}: could not be read`);
      }
    }

    // A later file must not overwrite an earlier file's row for the same employee.
    const seen = new Set<string>();
    const deduped = nextRows.map((row) => {
      if (!row.employee || row.action === 'error' || row.action === 'skip') return row;
      if (seen.has(row.employee.id)) {
        return { ...row, action: 'error' as const, message: 'Duplicate employee across files', payload: null };
      }
      seen.add(row.employee.id);
      return row;
    });

    setFiles(picked);
    setRows(deduped);
    setPdfs(matchPdfFiles(pdfFiles, employees));
    setFileErrors(errors);
    setParsing(false);
  };

  const readyRows = rows.filter((r) => r.action === 'create' || r.action === 'update');
  const readyPdfs = pdfs.filter((p) => p.employee);
  const problemCount = rows.filter((r) => r.action === 'error').length + pdfs.filter((p) => !p.employee).length;
  const skipCount = rows.filter((r) => r.action === 'skip').length;
  const canImport = (readyRows.length > 0 || readyPdfs.length > 0) && !importing && !parsing;

  const downloadTemplate = () => {
    const csv = buildTemplateCsv(year, month, employees);
    downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `payslip-import-${year}-${String(month).padStart(2, '0')}.csv`);
  };

  const runImport = async () => {
    setImporting(true);
    const { data: { user } } = await supabase.auth.getUser();
    let created = 0;
    let updated = 0;
    let attached = 0;
    const failures: string[] = [];
    const slipIdByEmp = new Map<string, string>();
    liveByEmp.forEach((slip, empId) => slipIdByEmp.set(empId, slip.id));

    for (let i = 0; i < readyRows.length; i++) {
      const row = readyRows[i];
      const emp = row.employee!;
      const payload = row.payload!;
      setProgress(`Payslips ${i + 1} of ${readyRows.length}…`);
      if (row.action === 'update' && row.existing) {
        const { error } = await supabase
          .from('payslips')
          .update({ ...payload, updated_at: new Date().toISOString() })
          .eq('id', row.existing.id)
          .eq('status', 'draft');
        if (error) failures.push(`${emp.employee_number}: ${error.message}`);
        else updated += 1;
      } else {
        const base = draftInsertPayload(emp, compensation[emp.id] || null, year, month, user?.id || null);
        const { data, error } = await supabase
          .from('payslips')
          .insert({ ...base, ...payload })
          .select('id')
          .single();
        if (error || !data) failures.push(`${emp.employee_number}: ${error?.message || 'insert failed'}`);
        else {
          created += 1;
          slipIdByEmp.set(emp.id, data.id as string);
        }
      }
    }

    for (let i = 0; i < readyPdfs.length; i++) {
      const match = readyPdfs[i];
      const emp = match.employee!;
      setProgress(`PDFs ${i + 1} of ${readyPdfs.length}…`);
      let slipId = slipIdByEmp.get(emp.id);
      if (!slipId) {
        const base = draftInsertPayload(emp, compensation[emp.id] || null, year, month, user?.id || null);
        const { data, error } = await supabase.from('payslips').insert(base).select('id').single();
        if (error || !data) {
          failures.push(`${match.file.name}: ${error?.message || 'could not create draft'}`);
          continue;
        }
        slipId = data.id as string;
        slipIdByEmp.set(emp.id, slipId);
        created += 1;
      }
      const path = pdfAttachmentPath(emp, year, month);
      const { error: upErr } = await supabase.storage
        .from('employee-documents')
        .upload(path, match.file, { upsert: true, contentType: 'application/pdf' });
      if (upErr) { failures.push(`${match.file.name}: ${upErr.message}`); continue; }
      const { error: updErr } = await supabase.from('payslips').update({
        attachment_path: path,
        attachment_name: match.file.name,
        updated_at: new Date().toISOString(),
      }).eq('id', slipId);
      if (updErr) failures.push(`${match.file.name}: ${updErr.message}`);
      else attached += 1;
    }

    setImporting(false);
    setProgress('');

    const parts: string[] = [];
    if (created) parts.push(`${created} created`);
    if (updated) parts.push(`${updated} updated`);
    if (attached) parts.push(`${attached} PDF${attached === 1 ? '' : 's'} attached`);
    if (parts.length) toast.success(`Payslip import: ${parts.join(', ')}`);
    if (failures.length) {
      toast.error(`${failures.length} item${failures.length === 1 ? '' : 's'} failed. ${failures[0]}`);
    }
    if (parts.length) await onDone();
    if (!failures.length) onClose();
    else {
      setRows((prev) => prev.map((r) => (r.action === 'create' || r.action === 'update' ? { ...r, action: 'skip', message: 'Processed' } : r)));
      setPdfs([]);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4" onClick={() => { if (!importing) onClose(); }}>
      <div
        role="dialog"
        aria-labelledby="bulk-payslip-title"
        className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl flex flex-col max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-6 py-5 border-b border-slate-100">
          <div className="w-11 h-11 bg-emerald-50 rounded-xl flex items-center justify-center">
            <Upload className="w-5 h-5 text-emerald-700" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 id="bulk-payslip-title" className="text-lg font-bold text-slate-900">Bulk upload payslips</h2>
            <p className="text-sm text-slate-500">{periodLabel(year, month)} · CSV or Excel for values, PDF for documents</p>
          </div>
          <button type="button" disabled={importing} onClick={onClose} className="min-h-[44px] min-w-[44px] rounded-lg hover:bg-slate-100 disabled:opacity-50" aria-label="Close">
            <X className="w-5 h-5 text-slate-400 mx-auto" />
          </button>
        </div>

        <div className="overflow-y-auto flex-1 px-6 py-5 space-y-5">
          <div className="grid gap-3 sm:grid-cols-3 text-sm">
            <div className="rounded-xl border border-slate-200 p-3 bg-slate-50">
              <p className="font-semibold text-slate-800 flex items-center gap-1.5"><FileSpreadsheet className="w-4 h-4" /> CSV / Excel (.xlsx)</p>
              <p className="text-xs text-slate-500 mt-1">One row per employee. Needs <code>employee_number</code>. Blank cells use the employee’s pay template; <code>0</code> means none.</p>
            </div>
            <div className="rounded-xl border border-slate-200 p-3 bg-slate-50">
              <p className="font-semibold text-slate-800">Columns</p>
              <p className="text-xs text-slate-500 mt-1">basic_salary, transport, housing, overtime, medical, bonus, nassit, paye, advance, unpaid_leave, <code>earning_*</code> / <code>deduction_*</code> for extras, payment_method, bank fields, notes.</p>
              <p className="text-xs text-slate-500 mt-1">Optional <code>pay_date</code> (YYYY-MM-DD) is separate from the selected pay period. Blank leaves a draft’s date unchanged.</p>
            </div>
            <div className="rounded-xl border border-slate-200 p-3 bg-slate-50">
              <p className="font-semibold text-slate-800">PDF</p>
              <p className="text-xs text-slate-500 mt-1">Name each file with the employee number, e.g. <code>ATN-0007-payslip.pdf</code>. It is attached to that employee’s payslip for this month.</p>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={importing || parsing}
              className="inline-flex items-center gap-2 min-h-[44px] px-4 bg-[#1e293b] text-white text-sm font-semibold rounded-xl hover:bg-[#0f172a] disabled:opacity-50"
            >
              {parsing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
              {files.length ? 'Choose different files' : 'Choose files'}
            </button>
            <button
              type="button"
              onClick={downloadTemplate}
              className="inline-flex items-center gap-2 min-h-[44px] px-4 border border-slate-200 text-sm font-semibold rounded-xl hover:bg-slate-50"
            >
              <Download className="w-4 h-4" /> Download CSV template
            </button>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept={ACCEPT}
              className="sr-only"
              onChange={(e) => {
                const picked = Array.from(e.target.files || []);
                e.target.value = '';
                if (picked.length) void processFiles(picked);
              }}
            />
          </div>

          {fileErrors.map((msg) => <ErrorBanner key={msg} message={msg} />)}

          {(rows.length > 0 || pdfs.length > 0) && (
            <div className="flex flex-wrap gap-2 text-xs font-semibold">
              <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700">{readyRows.length} payslip{readyRows.length === 1 ? '' : 's'} ready</span>
              <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700">{readyPdfs.length} PDF{readyPdfs.length === 1 ? '' : 's'} matched</span>
              {skipCount > 0 && <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-600">{skipCount} skipped</span>}
              {problemCount > 0 && <span className="px-2.5 py-1 rounded-full bg-red-50 text-red-600">{problemCount} need fixing</span>}
            </div>
          )}

          {rows.length > 0 && (
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <div className="overflow-x-auto max-h-72 overflow-y-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-white">
                    <tr className="text-left text-[11px] uppercase tracking-wider text-slate-400 border-b border-slate-100">
                      <th className="px-3 py-2">Row</th>
                      <th className="px-3 py-2">Employee</th>
                      <th className="px-3 py-2">Pay date</th>
                      <th className="px-3 py-2 text-right">Gross</th>
                      <th className="px-3 py-2 text-right">Deductions</th>
                      <th className="px-3 py-2 text-right">Net</th>
                      <th className="px-3 py-2">Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const payDate = row.payload?.pay_date ?? row.existing?.pay_date;
                      return (
                        <tr key={`${row.line}-${row.employeeRef}`} className="border-b border-slate-50">
                          <td className="px-3 py-2 text-xs text-slate-400">{row.line}</td>
                          <td className="px-3 py-2">
                            <p className="font-medium text-slate-900">{row.employee?.full_name || '—'}</p>
                            <p className="text-xs text-slate-400 font-mono">{row.employeeRef}</p>
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">{payDate ? formatPayDate(payDate) : '—'}</td>
                          <td className="px-3 py-2 text-right">{row.payload ? money(row.payload.gross_pay) : '—'}</td>
                          <td className="px-3 py-2 text-right">{row.payload ? money(row.payload.total_deductions) : '—'}</td>
                          <td className="px-3 py-2 text-right font-medium">{row.payload ? money(row.payload.net_pay) : '—'}</td>
                          <td className="px-3 py-2">
                            <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${ACTION_STYLE[row.action]}`}>
                              {row.action === 'error' ? <AlertCircle className="w-3 h-3" /> : <Check className="w-3 h-3" />}
                              {row.message}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {pdfs.length > 0 && (
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <div className="overflow-x-auto max-h-56 overflow-y-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-white">
                    <tr className="text-left text-[11px] uppercase tracking-wider text-slate-400 border-b border-slate-100">
                      <th className="px-3 py-2">PDF</th>
                      <th className="px-3 py-2">Employee</th>
                      <th className="px-3 py-2">Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pdfs.map((p) => (
                      <tr key={`${p.file.name}-${p.file.size}`} className="border-b border-slate-50">
                        <td className="px-3 py-2 text-xs font-mono text-slate-600">{p.file.name}</td>
                        <td className="px-3 py-2">{p.employee ? `${p.employee.full_name} · ${p.employee.employee_number}` : '—'}</td>
                        <td className="px-3 py-2">
                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${p.employee ? ACTION_STYLE.create : ACTION_STYLE.error}`}>
                            {p.employee ? <Check className="w-3 h-3" /> : <AlertCircle className="w-3 h-3" />}
                            {p.message}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        <div className="px-6 py-4 border-t border-slate-100 flex flex-wrap items-center justify-end gap-2">
          {progress && <span className="mr-auto text-sm text-slate-500">{progress}</span>}
          <button type="button" disabled={importing} onClick={onClose} className="min-h-[44px] px-4 border border-slate-200 rounded-xl text-sm font-medium hover:bg-slate-50 disabled:opacity-50">
            Cancel
          </button>
          <button
            type="button"
            disabled={!canImport}
            onClick={() => void runImport()}
            className="inline-flex items-center gap-2 min-h-[44px] px-4 bg-emerald-600 text-white rounded-xl text-sm font-semibold hover:bg-emerald-700 disabled:opacity-50"
          >
            {importing && <Loader2 className="w-4 h-4 animate-spin" />}
            Import {readyRows.length} payslip{readyRows.length === 1 ? '' : 's'}{readyPdfs.length ? ` + ${readyPdfs.length} PDF${readyPdfs.length === 1 ? '' : 's'}` : ''}
          </button>
        </div>
      </div>
    </div>
  );
}
