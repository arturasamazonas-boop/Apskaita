-- Pay-outs per employee: when and how much of a month's pay was really paid (an advance, the rest, a final
-- settlement). Each pay-out can book its own entry (D payable pay / K the money account) and decides the month and the
-- half of the month in which the pay and its income tax are declared in GPM313.
CREATE TABLE payroll_payments (
  id bigserial PRIMARY KEY,
  run_id bigint NOT NULL REFERENCES payroll_runs(id),
  line_id bigint NOT NULL REFERENCES payroll_lines(id),
  employee_id bigint NOT NULL REFERENCES employees(id),
  pay_date date NOT NULL,
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  account_code text REFERENCES accounts(code),          -- money account credited; NULL: booked elsewhere (bank statement)
  journal_entry_id bigint REFERENCES journal_entries(id),
  note text NOT NULL DEFAULT '',
  created_by bigint REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payroll_payments_line_idx ON payroll_payments(line_id);
CREATE INDEX payroll_payments_date_idx ON payroll_payments(pay_date);
