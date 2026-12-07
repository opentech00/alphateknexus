-- Payroll date is optional and separate from the timestamp when HR issued the slip.
ALTER TABLE public.payslips ADD COLUMN IF NOT EXISTS pay_date date;
