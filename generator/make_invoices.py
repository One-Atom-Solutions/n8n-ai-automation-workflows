# Generates fictional sample invoices (PDF) for demoing the AP workflow. All companies/numbers are made up.
from reportlab.lib.pagesizes import A4
from reportlab.lib import colors
from reportlab.pdfgen import canvas
import os
out = os.path.join(os.path.dirname(__file__), '..', 'sample-data', 'invoices')

def sym(c): return {'USD': '$', 'GBP': '£'}[c]

def invoice(fname, vendor, addr, number, po, date, due, cur, lines, tax_rate, terms, note=None, wrong_total=None):
    c = canvas.Canvas(os.path.join(out, fname), pagesize=A4)
    w, h = A4
    c.setFillColor(colors.HexColor('#1f3a5f')); c.rect(0, h-90, w, 90, fill=1, stroke=0)
    c.setFillColor(colors.white); c.setFont('Helvetica-Bold', 22); c.drawString(40, h-55, vendor)
    c.setFont('Helvetica', 10); c.drawString(40, h-72, addr)
    c.setFillColor(colors.black); c.setFont('Helvetica-Bold', 26); c.drawRightString(w-40, h-140, 'INVOICE')
    c.setFont('Helvetica', 11)
    y = h-170
    for k, v in [('Invoice No:', number), ('Invoice Date:', date), ('Due Date:', due), ('PO Number:', po or '-'), ('Payment Terms:', terms)]:
        c.drawString(360, y, k); c.drawString(450, y, v); y -= 16
    c.setFont('Helvetica-Bold', 11); c.drawString(40, h-170, 'Bill To:'); c.setFont('Helvetica', 11)
    c.drawString(40, h-186, 'Northwind Outfitters LLC'); c.drawString(40, h-202, '12 Market Street'); c.drawString(40, h-218, 'Austin, TX 78701')
    y = h-290
    c.setFillColor(colors.HexColor('#e9eef5')); c.rect(40, y-6, w-80, 22, fill=1, stroke=0); c.setFillColor(colors.black)
    c.setFont('Helvetica-Bold', 10)
    c.drawString(46, y, 'Description'); c.drawRightString(370, y, 'Qty'); c.drawRightString(450, y, 'Unit price'); c.drawRightString(w-46, y, 'Amount')
    c.setFont('Helvetica', 10); y -= 26
    sub = 0
    for d, q, p in lines:
        amt = q * p; sub += amt
        c.drawString(46, y, d); c.drawRightString(370, y, str(q)); c.drawRightString(450, y, f'{sym(cur)}{p:,.2f}'); c.drawRightString(w-46, y, f'{sym(cur)}{amt:,.2f}'); y -= 20
    tax = round(sub * tax_rate, 2); total = wrong_total if wrong_total is not None else round(sub + tax, 2)
    y -= 10; c.line(360, y+14, w-40, y+14)
    for k, v, b in [('Subtotal', sub, False), (f'Tax ({int(tax_rate*100)}%)', tax, False), ('TOTAL DUE', total, True)]:
        c.setFont('Helvetica-Bold' if b else 'Helvetica', 11 if not b else 13)
        c.drawString(370, y, k); c.drawRightString(w-46, y, f'{sym(cur)}{v:,.2f}'); y -= 20
    c.setFont('Helvetica', 9); c.setFillColor(colors.HexColor('#444444'))
    c.drawString(40, 120, f'Currency: {cur}. Please pay by bank transfer quoting the invoice number.')
    if note:
        c.setFillColor(colors.HexColor('#b42318')); c.setFont('Helvetica-Bold', 10)
        for i, line in enumerate(note): c.drawString(40, 100 - i*14, line)
    c.showPage(); c.save()

invoice('A-acme-INV-1001.pdf', 'Acme Supplies Ltd', '45 Industrial Way, Manchester M1 2AB, UK', 'INV-1001', 'PO-7781', '2026-12-01', '2026-12-31', 'GBP',
        [('Steel brackets (box of 50)', 4, 62.50), ('Fixing kit', 10, 18.00)], 0.20, '2/10 net 30')
invoice('A2-acme-INV-1002.pdf', 'Acme Supplies Ltd', '45 Industrial Way, Manchester M1 2AB, UK', 'INV-1002', 'PO-7790', '2026-12-04', '2027-01-03', 'GBP',
        [('Steel brackets (box of 50)', 2, 62.50)], 0.20, 'Net 30')
invoice('B-globex-G-554-BANK-CHANGED.pdf', 'Globex Consulting Inc', '500 Park Ave, New York, NY 10022, USA', 'G-554', None, '2026-12-02', '2026-12-30', 'USD',
        [('Automation consulting - November', 40, 150.00)], 0.0, 'Net 30',
        note=['NOTICE: Our bank details have changed. Please send all future payments', 'to the new account shown on our website. Old account is closed.'])
invoice('C-initech-1207-BAD-MATH.pdf', 'Initech Office Services', '8 King Street, London EC2V 8AU, UK', '1207', 'PO-7802', '2026-12-03', '2026-12-31', 'GBP',
        [('Monthly cleaning service', 1, 480.00), ('Window cleaning', 2, 95.00)], 0.20, 'Net 28', wrong_total=910.00)
print('done')
