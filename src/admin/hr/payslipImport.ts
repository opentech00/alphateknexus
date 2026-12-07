import type { Employee } from './types';
import {
  isValidPayDate,
  linesFromCompensation,
  payslipAttachmentPath,
  payslipTotals,
  periodBounds,
  roundMoney,
  storageFolder,
  SUGGESTED_DEDUCTIONS,
  SUGGESTED_EARNINGS,
  type EmployeeCompensation,
  type PaymentMethod,
  type Payslip,
  type PayslipLine,
} from './payslip';

export const MAX_IMPORT_ROWS = 2000;
export const MAX_PDF_SIZE = 10 * 1024 * 1024;
export const DATA_EXTENSIONS = ['csv', 'xlsx'] as const;

export type PayslipImportAction = 'create' | 'update' | 'skip' | 'error';

export interface PayslipImportPayload {
  earnings: PayslipLine[];
  deductions: PayslipLine[];
  gross_pay: number;
  total_deductions: number;
  net_pay: number;
  pay_date?: string;
  payment_method: PaymentMethod;
  bank_name: string | null;
  account_name: string | null;
  account_number: string | null;
  notes: string | null;
}

export interface PayslipImportRow {
  line: number;
  employeeRef: string;
  employee: Employee | null;
  action: PayslipImportAction;
  message: string;
  payload: PayslipImportPayload | null;
  existing: Payslip | null;
}

export interface PayslipPdfMatch {
  file: File;
  employee: Employee | null;
  message: string;
}

export interface PayslipImportContext {
  employees: Employee[];
  compensation: Record<string, EmployeeCompensation>;
  liveByEmp: Map<string, Payslip>;
  year: number;
  month: number;
}

function slug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function titleCase(code: string): string {
  return code
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Minimal RFC-4180 style CSV reader (quotes, CRLF, BOM, comma/semicolon/tab). */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] || '';
  const candidates = [',', ';', '\t'];
  let delim = ',';
  let best = 0;
  for (const d of candidates) {
    const n = firstLine.split(d).length;
    if (n > best) { best = n; delim = d; }
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function cellToString(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).trim();
}

export function fileExtension(name: string): string {
  const parts = name.toLowerCase().split('.');
  return parts.length > 1 ? parts[parts.length - 1] : '';
}

/** Read a CSV or XLSX file into a string table. Throws a readable Error on unsupported input. */
export async function readTableFile(file: File): Promise<string[][]> {
  const ext = fileExtension(file.name);
  let table: string[][];
  if (ext === 'csv') {
    table = parseCsv(await file.text());
  } else if (ext === 'xlsx') {
    const { readSheet } = await import('read-excel-file/browser');
    const sheet = await readSheet(file);
    table = sheet.map((row) => row.map(cellToString));
  } else if (ext === 'xls') {
    throw new Error(`${file.name}: legacy .xls is not supported. Save it as .xlsx or CSV.`);
  } else {
    throw new Error(`${file.name}: use CSV, XLSX or PDF.`);
  }
  const trimmed = table
    .map((r) => r.map((c) => c.trim()))
    .filter((r) => r.some((c) => c !== ''));
  if (trimmed.length > MAX_IMPORT_ROWS + 1) {
    throw new Error(`${file.name}: more than ${MAX_IMPORT_ROWS} rows. Split the file.`);
  }
  return trimmed;
}

const EMPLOYEE_KEYS = ['employee_number', 'employee_id', 'employee_no', 'emp_no', 'staff_id', 'staff_number', 'id_number'];
const EMAIL_KEYS = ['email', 'employee_email'];
const PERIOD_KEYS = ['period', 'month', 'pay_period'];
const PAY_DATE_KEYS = ['pay_date', 'payment_date', 'date'];
const BASIC_KEYS = ['basic_salary', 'basic', 'basic_pay'];
const NOTES_KEYS = ['notes', 'note', 'remarks'];

const KNOWN_EARNINGS = new Map(SUGGESTED_EARNINGS.map((s) => [s.code, s.label]));
const KNOWN_DEDUCTIONS = new Map(SUGGESTED_DEDUCTIONS.map((s) => [s.code, s.label]));

interface ColumnMap {
  employee: number;
  email: number;
  period: number;
  payDate: number;
  basic: number;
  notes: number;
  paymentMethod: number;
  bankName: number;
  accountName: number;
  accountNumber: number;
  earnings: { index: number; code: string; label: string }[];
  deductions: { index: number; code: string; label: string }[];
}

function findIndex(headers: string[], keys: string[]): number {
  for (const key of keys) {
    const idx = headers.indexOf(key);
    if (idx >= 0) return idx;
  }
  return -1;
}

function mapColumns(headerRow: string[]): ColumnMap {
  const headers = headerRow.map(slug);
  const earnings: ColumnMap['earnings'] = [];
  const deductions: ColumnMap['deductions'] = [];

  headers.forEach((h, index) => {
    if (!h) return;
    if (h.startsWith('earning_')) {
      const code = h.slice('earning_'.length);
      if (code) earnings.push({ index, code, label: KNOWN_EARNINGS.get(code) || titleCase(code) });
    } else if (h.startsWith('deduction_')) {
      const code = h.slice('deduction_'.length);
      if (code) deductions.push({ index, code, label: KNOWN_DEDUCTIONS.get(code) || titleCase(code) });
    } else if (KNOWN_EARNINGS.has(h)) {
      earnings.push({ index, code: h, label: KNOWN_EARNINGS.get(h)! });
    } else if (KNOWN_DEDUCTIONS.has(h)) {
      deductions.push({ index, code: h, label: KNOWN_DEDUCTIONS.get(h)! });
    }
  });

  return {
    employee: findIndex(headers, EMPLOYEE_KEYS),
    email: findIndex(headers, EMAIL_KEYS),
    period: findIndex(headers, PERIOD_KEYS),
    payDate: findIndex(headers, PAY_DATE_KEYS),
    basic: findIndex(headers, BASIC_KEYS),
    notes: findIndex(headers, NOTES_KEYS),
    paymentMethod: findIndex(headers, ['payment_method', 'pay_method']),
    bankName: findIndex(headers, ['bank_name', 'bank']),
    accountName: findIndex(headers, ['account_name', 'account_holder']),
    accountNumber: findIndex(headers, ['account_number', 'account_no', 'bank_account']),
    earnings,
    deductions,
  };
}

/** Parse a money cell. Blank -> null. Returns NaN for unreadable values. */
function parseAmount(raw: string | undefined): number | null {
  if (raw == null) return null;
  const cleaned = raw
    .replace(/sle|le|leones?|nle/gi, '')
    .replace(/[,\s]/g, '')
    .replace(/^\((.*)\)$/, '-$1');
  if (cleaned === '') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? roundMoney(n) : Number.NaN;
}

function parsePeriod(raw: string): { year: number; month: number } | null {
  const m = raw.trim().match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return { year, month };
}

function parsePaymentMethod(raw: string): PaymentMethod | null {
  const s = slug(raw);
  if (!s) return null;
  if (s.includes('bank')) return 'bank_transfer';
  if (s === 'cash') return 'cash';
  if (s === 'other' || s === 'mobile_money' || s === 'cheque' || s === 'check') return 'other';
  return null;
}

function clean(raw: string | undefined): string | null {
  const v = (raw || '').trim();
  return v === '' ? null : v;
}

function findEmployee(ref: string, email: string | null, employees: Employee[]): Employee | null {
  const needle = ref.trim().toLowerCase();
  if (needle) {
    const hit = employees.find((e) => e.employee_number.toLowerCase() === needle);
    if (hit) return hit;
  }
  if (email) {
    const mail = email.toLowerCase();
    const hit = employees.find((e) => e.email.toLowerCase() === mail);
    if (hit) return hit;
  }
  return null;
}

export function validateImportTable(table: string[][], ctx: PayslipImportContext): { rows: PayslipImportRow[]; fatal: string | null } {
  if (table.length < 2) {
    return { rows: [], fatal: 'The file needs a header row and at least one employee row.' };
  }
  const cols = mapColumns(table[0]);
  if (cols.employee < 0 && cols.email < 0) {
    return { rows: [], fatal: 'Missing an employee_number (or email) column.' };
  }

  const seen = new Set<string>();
  const rows: PayslipImportRow[] = [];

  for (let r = 1; r < table.length; r++) {
    const cells = table[r];
    const line = r + 1;
    const ref = cols.employee >= 0 ? (cells[cols.employee] || '').trim() : '';
    const emailCell = cols.email >= 0 ? clean(cells[cols.email]) : null;
    const base: PayslipImportRow = {
      line, employeeRef: ref || emailCell || '—', employee: null, action: 'error', message: '', payload: null, existing: null,
    };

    const employee = findEmployee(ref, emailCell, ctx.employees);
    if (!employee) {
      rows.push({ ...base, message: 'Employee not found' });
      continue;
    }
    base.employee = employee;
    base.employeeRef = employee.employee_number;

    if (seen.has(employee.id)) {
      rows.push({ ...base, message: 'Duplicate row for this employee' });
      continue;
    }
    seen.add(employee.id);

    if (cols.period >= 0 && (cells[cols.period] || '').trim()) {
      const p = parsePeriod(cells[cols.period]);
      if (!p) {
        rows.push({ ...base, message: `Unreadable period "${cells[cols.period]}" (use YYYY-MM)` });
        continue;
      }
      if (p.year !== ctx.year || p.month !== ctx.month) {
        rows.push({ ...base, message: `Period ${cells[cols.period]} does not match the selected month` });
        continue;
      }
    }

    const existing = ctx.liveByEmp.get(employee.id) || null;
    base.existing = existing;
    if (existing?.status === 'issued') {
      rows.push({ ...base, action: 'skip', message: 'Already issued — void it first to replace' });
      continue;
    }

    const payDate = cols.payDate >= 0 ? clean(cells[cols.payDate]) : null;
    if (payDate && !isValidPayDate(payDate)) {
      rows.push({ ...base, message: `Invalid pay date "${payDate}" (use YYYY-MM-DD)` });
      continue;
    }

    const comp = ctx.compensation[employee.id] || null;

    const bad: string[] = [];
    const num = (raw: string | undefined, label: string): number | null => {
      const v = parseAmount(raw);
      if (v != null && Number.isNaN(v)) { bad.push(`${label} is not a number`); return null; }
      if (v != null && v < 0) { bad.push(`${label} cannot be negative`); return null; }
      return v;
    };

    const basicCell = cols.basic >= 0 ? num(cells[cols.basic], 'Basic salary') : null;
    const fileEarnings: PayslipLine[] = [];
    let earningsProvided = basicCell != null;
    for (const c of cols.earnings) {
      const v = num(cells[c.index], c.label);
      if (v == null) continue;
      earningsProvided = true;
      if (v > 0) fileEarnings.push({ code: c.code, label: c.label, amount: v });
    }

    const fileDeductions: PayslipLine[] = [];
    let deductionsProvided = false;
    for (const c of cols.deductions) {
      const v = num(cells[c.index], c.label);
      if (v == null) continue;
      deductionsProvided = true;
      if (v > 0) fileDeductions.push({ code: c.code, label: c.label, amount: v });
    }

    if (bad.length) {
      rows.push({ ...base, message: bad.join('; ') });
      continue;
    }

    const template = linesFromCompensation(comp);
    const basic = basicCell ?? template.basic;
    const earnings = earningsProvided
      ? [{ code: 'basic', label: 'Basic salary', amount: basic }, ...fileEarnings]
      : template.earnings;
    const deductions = deductionsProvided ? fileDeductions : template.deductions;
    const totals = payslipTotals(earnings, deductions, basic);

    if (totals.gross_pay <= 0) {
      rows.push({ ...base, message: 'No earnings — add basic salary or set a pay template' });
      continue;
    }
    if (totals.net_pay < 0) {
      rows.push({ ...base, message: 'Deductions exceed gross pay' });
      continue;
    }

    const bankName = (cols.bankName >= 0 ? clean(cells[cols.bankName]) : null) ?? comp?.bank_name ?? null;
    const accountName = (cols.accountName >= 0 ? clean(cells[cols.accountName]) : null) ?? comp?.account_name ?? null;
    const accountNumber = (cols.accountNumber >= 0 ? clean(cells[cols.accountNumber]) : null) ?? comp?.account_number ?? null;
    const methodCell = cols.paymentMethod >= 0 ? (cells[cols.paymentMethod] || '').trim() : '';
    let method = parsePaymentMethod(methodCell);
    if (methodCell && !method) {
      rows.push({ ...base, message: `Unknown payment method "${methodCell}" (bank_transfer, cash, other)` });
      continue;
    }
    if (!method) method = accountNumber ? 'bank_transfer' : 'cash';

    rows.push({
      ...base,
      action: existing ? 'update' : 'create',
      message: existing ? 'Update draft' : 'Create draft',
      payload: {
        earnings: totals.earnings,
        deductions: totals.deductions,
        gross_pay: totals.gross_pay,
        total_deductions: totals.total_deductions,
        net_pay: totals.net_pay,
        ...(payDate ? { pay_date: payDate } : {}),
        payment_method: method,
        bank_name: bankName,
        account_name: accountName,
        account_number: accountNumber,
        notes: cols.notes >= 0 ? clean(cells[cols.notes]) : null,
      },
    });
  }

  return { rows, fatal: null };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Match a PDF to an employee by employee number in the file name (e.g. ATN-0007-payslip.pdf). */
export function matchPdfFiles(files: File[], employees: Employee[]): PayslipPdfMatch[] {
  return files.map((file) => {
    if (fileExtension(file.name) !== 'pdf') {
      return { file, employee: null, message: 'Not a PDF' };
    }
    if (file.size > MAX_PDF_SIZE) {
      return { file, employee: null, message: 'Larger than 10MB' };
    }
    const hits = employees.filter((e) => {
      const re = new RegExp(`(^|[^A-Za-z0-9])${escapeRegex(e.employee_number)}(?![A-Za-z0-9])`, 'i');
      return re.test(file.name);
    });
    if (hits.length === 0) return { file, employee: null, message: 'No employee number in the file name' };
    if (hits.length > 1) return { file, employee: null, message: 'Matches more than one employee' };
    return { file, employee: hits[0], message: 'Attach to payslip' };
  });
}

export function draftInsertPayload(
  emp: Employee,
  comp: EmployeeCompensation | null,
  year: number,
  month: number,
  createdBy: string | null,
) {
  const from = linesFromCompensation(comp);
  const totals = payslipTotals(from.earnings, from.deductions, from.basic);
  const bounds = periodBounds(year, month);
  return {
    employee_id: emp.id,
    period_year: year,
    period_month: month,
    period_start: bounds.start,
    period_end: bounds.end,
    status: 'draft' as const,
    currency: 'SLE',
    earnings: totals.earnings,
    deductions: totals.deductions,
    gross_pay: totals.gross_pay,
    total_deductions: totals.total_deductions,
    net_pay: totals.net_pay,
    payment_method: (comp?.account_number ? 'bank_transfer' : 'cash') as PaymentMethod,
    bank_name: comp?.bank_name || null,
    account_name: comp?.account_name || null,
    account_number: comp?.account_number || null,
    created_by: createdBy,
  };
}

export function pdfAttachmentPath(emp: Employee, year: number, month: number): string {
  return payslipAttachmentPath(storageFolder(emp.user_id, emp.id), year, month, 'pdf');
}

export const IMPORT_TEMPLATE_HEADERS = [
  'employee_number',
  'period',
  'pay_date',
  'basic_salary',
  'transport',
  'housing',
  'overtime',
  'medical',
  'bonus',
  'nassit',
  'paye',
  'advance',
  'unpaid_leave',
  'payment_method',
  'bank_name',
  'account_name',
  'account_number',
  'notes',
] as const;

function csvCell(v: string): string {
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function buildTemplateCsv(year: number, month: number, employees: Employee[]): string {
  const period = `${year}-${String(month).padStart(2, '0')}`;
  const sample = employees.slice(0, 3);
  const lines = [IMPORT_TEMPLATE_HEADERS.join(',')];
  const addRow = (values: Partial<Record<(typeof IMPORT_TEMPLATE_HEADERS)[number], string>>) => {
    lines.push(IMPORT_TEMPLATE_HEADERS.map((header) => csvCell(values[header] ?? '')).join(','));
  };
  if (sample.length === 0) {
    addRow({ employee_number: 'ATN-0001', period, basic_salary: '1500000', payment_method: 'bank_transfer' });
  } else {
    for (const e of sample) {
      addRow({ employee_number: e.employee_number, period });
    }
  }
  return `${lines.join('\r\n')}\r\n`;
}
