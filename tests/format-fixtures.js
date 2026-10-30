// 未测格式的回归夹具：全部在内存里构造，不读磁盘、不碰 data/state.json。
// 覆盖 OFX(SGML/GBK、latin1)、QFX(OFX2 XML)、camt.053、通用 XML、TSV/XLS/XLSM/ODS、GBK CSV、
// 压缩包里的非表格格式、假 RAR、以及 PDF（需要真实中文字体，单独生成到系统临时目录）。
import * as XLSXns from 'xlsx';
import iconv from 'iconv-lite';
import { zipSync } from 'fflate';

const XLSX = XLSXns.default ?? XLSXns;

const u8 = b => (b instanceof Uint8Array ? b : new Uint8Array(b));
const gbk = s => u8(iconv.encode(s, 'gbk'));
const latin1 = s => u8(iconv.encode(s, 'windows-1252'));
const utf8 = s => u8(new TextEncoder().encode(s));

// —— OFX / QFX ——
function ofxHead(enc, charset) {
  return `OFXHEADER:100\r\nDATA:OFXSGML\r\nVERSION:102\r\nSECURITY:NONE\r\nENCODING:${enc}\r\nCHARSET:${charset}\r\n` +
    `LANGUAGE:zh_CN\r\nCOMPRESSION:NONE\r\nOLDFILEUID:NONE\r\nNEWFILEUID:NONE\r\n\r\n`;
}

// SGML 写法：数据元素省略闭合标签，交给 xmlread 的隐式闭合
function ofxSgml(rows, { acctId = '6222000012345678', bankId = '0308', curdef = '156' } = {}) {
  const trn = r => `<STMTTRN><TRNTYPE>${r.type}<DTPOSTED>${r.dt}<TRNAMT>${r.amt}<FITID>${r.id}<NAME>${r.name}` +
    (r.memo ? `<MEMO>${r.memo}` : '') + (r.check ? `<CHECKNUMID>${r.check}` : '') + '</STMTTRN>';
  return ofxHead('936', '936') +
    '<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>20260531120000<LANGUAGE>zh_CN</SONRS></SIGNONMSGSRSV1>' +
    '<BANKMSGSRSV1><STMTTRNRS><TRNUID>1001' + (curdef ? `<CURDEF>${curdef}` : '') +
    '<STATUS><CODE>0<SEVERITY>INFO</STATUS>' +
    `<BANKACCTFROM><BANKID>${bankId}<ACCTID>${acctId}<ACCTTYPE>CHECKING</BANKACCTFROM>` +
    '<BANKTRANLIST><DTSTART>20260501<DTEND>20260531' +
    rows.map(trn).join('') +
    '</BANKTRANLIST><LEDGERBAL><BALAMT>7031.60<DTASOF>20260531120000</LEDGERBAL></STMTTRNRS></BANKMSGSRSV1></OFX>';
}

const OFX_ROWS = [
  { type: 'DEBIT', dt: '20260502101233', amt: '18.50', id: 'OFX-001', name: '星巴克咖啡', memo: '餐饮' },
  { type: 'CREDIT', dt: '20260503090000', amt: '3200.00', id: 'OFX-002', name: '某某科技有限公司', memo: '代发工资' },
  { type: 'XFER', dt: '20260509120000', amt: '1000.00', id: 'OFX-003', name: '本人账户' },
  { type: 'DIRECTDEBIT', dt: '20260510083000', amt: '-99.90', id: 'OFX-004', name: '国家电网', memo: '水电燃气' },
];

// 同一账户隔天再导一次：银行把新交易插在最前面，行序整体后移
const OFX_ROWS_GROWN = [
  { type: 'POS', dt: '20260511190500', amt: '-45.00', id: 'OFX-005', name: '全家便利店', memo: '便利店' },
  ...OFX_ROWS,
];

// QFX 走 OFX 2.x 的 XML 写法：有声明与命名空间、标签齐全，但聚合名与 1.x 一致（STMTTRN/CCACCTFROM）
function qfxXml(rows) {
  const trn = r => `<STMTTRN><TRNTYPE>${r.type}</TRNTYPE><DTPOSTED>${r.dt}</DTPOSTED><TRNAMT>${r.amt}</TRNAMT>` +
    `<FITID>${r.id}</FITID><NAME>${r.name}</NAME><MEMO>${r.memo || ''}</MEMO></STMTTRN>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<OFX xmlns="http://ofx.net/types/2003/04">` +
    `<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS>` +
    `<DTSERVER>20260531120000</DTSERVER><LANGUAGE>zh_CN</LANGUAGE></SONRS></SIGNONMSGSRSV1>` +
    `<CREDITCARDMSGSRSV1><CCSTMTTRNRS><TRNUID>2001</TRNUID><CURDEF>156</CURDEF>` +
    `<STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS>` +
    `<CCACCTFROM><ACCTID>4111111111111111</ACCTID></CCACCTFROM>` +
    `<BANKTRANLIST><DTSTART>20260501</DTSTART><DTEND>20260531</DTEND>` +
    rows.map(trn).join('') +
    `</BANKTRANLIST><LEDGERBAL><BALAMT>12031.60</BALAMT><DTASOF>20260531120000</DTASOF></LEDGERBAL>` +
    `</CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;
}

const QFX_ROWS = [
  { type: 'INT', dt: '20260520000000', amt: '52.30', id: 'QFX-001', name: '活期利息', memo: '结息' },
  { type: 'FEE', dt: '20260525000000', amt: '12.00', id: 'QFX-002', name: '账户服务费' },
  { type: 'POS', dt: '20260526183000', amt: '-268.00', id: 'QFX-003', name: '京东商城', memo: '网络购物' },
];

// latin1 头 + CP1252 控制区字节（0x80=€ 0x92=’），验证 fixWindows1252 的补表
function ofxLatin1() {
  const body = '<OFX><BANKMSGSRSV1><STMTTRNRS><TRNUID>3001' +
    '<BANKACCTFROM><BANKID>BANK1<ACCTID>GB1234567890123456</BANKACCTFROM>' +
    '<BANKTRANLIST><DTSTART>20260501<DTEND>20260531' +
    '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260514180000<TRNAMT>24.60<FITID>LAT-001<NAME>Café D’Ambrosio €12<MEMO>TRATTORIA ' +
    '</STMTTRN></BANKTRANLIST></STMTTRNRS></BANKMSGSRSV1></OFX>';
  return ofxHead('1252', '1252') + body;
}

// —— ISO20022 camt.053（银行对账单报文，Ntry 即一笔分录）——
function camt053() {
  const ntry = (ref, ccy, amt, cd, day, partyTag, party, memo, txCode) => `<Ntry>
      <Amt Ccy="${ccy}">${amt}</Amt><CdtDbtInd>${cd}</CdtDbtInd><Rcrd><Cd>N</Cd></Rcrd><Sts>BOOK</Sts>
      <BookgDt><Dt>${day}</Dt></BookgDt><ValDt><Dt>${day}</Dt></ValDt><AcctSvcrRef>${ref}</AcctSvcrRef>
      <BkTxCd><Prtry><Cd>${txCode}</Cd></Prtry></BkTxCd><AddtlNtryInf>${memo}</AddtlNtryInf>
      <NtryDtls><TxDtls><RltdAgts><${partyTag}><Pty><Nm>${party}</Nm></Pty></${partyTag}></RltdAgts></TxDtls></NtryDtls>
    </Ntry>`;
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><GrpHdr>' +
    '<MsgId>MSG-1</MsgId><CreDtTm>2026-05-31T12:00:00</CreDtTm></GrpHdr><Stmt><Id>STMT-1</Id>' +
    '<Acct><Id><Othr><Id>DE44123456780001950050</Id></Othr></Id><Ccy>EUR</Ccy><Nm>个人结算账户</Nm></Acct>' +
    '<Bal><Tp><Prtry>BAL</Prtry></Tp><Amt Ccy="EUR">7031.60</Amt></Bal>' +
    ntry('CAMT-001', 'CNY', '268.00', 'DBIT', '2026-05-05', 'Cdtr', '京东商城', '网络购物', 'CNCS') +
    ntry('CAMT-002', 'CNY', '3200.00', 'CREDT', '2026-05-03', 'Dbtr', '某某科技有限公司', '代发工资', 'SALA') +
    // 缺 CdtDbtInd 的分录靠金额符号定方向；其内层 BtchNtry 只是汇总，不能再当成一笔
    '<Ntry><Amt Ccy="EUR">-18.50</Amt><Rcrd><Cd>N</Cd></Rcrd><BookgDt><Dt>2026-05-02</Dt></BookgDt>' +
    '<NtryRef>CAMT-003</NtryRef><RltdAgts><Cdtr><Pty><Nm>星巴克咖啡</Nm></Pty></Cdtr></RltdAgts>' +
    '<NtryDtls><Btch><BtchNtry><Amt Ccy="EUR">18.50</Amt><CdtDbtInd>DBIT</CdtDbtInd>' +
    '<RltdAgts><Cdtr><Pty><Nm>批量汇总行</Nm></Pty></Cdtr></RltdAgts></BtchNtry></Btch></NtryDtls></Ntry>' +
    '</Stmt></BkToCstmrStmt></Document>';
}

// —— 通用 XML（各记账软件自定义导出）——
function genericXml() {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<bookExport version="3">' +
    '<records count="4">' +
    '<record acct="6222000012345678"><交易日期>2026-05-02 10:12:33</交易日期><交易金额>18.50</交易金额>' +
    '<收支>支出</收支><交易对方>星巴克咖啡</交易对方><分类>餐饮</分类><自定义编码>GEN-001</自定义编码></record>' +
    '<record acct="6222000012345678"><交易日期>2026-05-03</交易日期><收入金额>3200.00</收入金额><支出金额></支出金额>' +
    '<交易对方>某某科技有限公司</交易对方><备注>代发工资</备注><自定义编码>GEN-002</自定义编码></record>' +
    '<record acct="6222000012345678"><交易日期>2026-05-11</交易日期><交易金额>-45.00</交易金额>' +
    '<交易对方>全家便利店</交易对方><自定义编码>GEN-003</自定义编码></record>' +
    '<record Status="交易关闭"><交易日期>2026-05-12</交易日期><交易金额>9.00</交易金额>' +
    '<交易对方>已取消的订单</交易对方><自定义编码>GEN-004</自定义编码></record>' +
    '</records></bookExport>';
}

// 不是账单的 XML：应当报「未识别到交易记录」而不是崩掉
function notAStatementXml() {
  return '<?xml version="1.0" encoding="UTF-8"?><manifest><files><file>a.txt</file><file>b.txt</file></files></manifest>';
}

// —— 表格族（TSV / XLS / XLSM / ODS / GBK CSV）——
const SHEET_HEAD = ['交易日期', '交易金额', '收/支', '交易对方', '备注'];
const SHEET_ROWS = [
  ['2026-05-02 10:12:33', 18.5, '支', '星巴克咖啡', '餐饮'],
  ['2026-05-03 09:00:00', 3200, '收', '某某科技有限公司', '代发工资'],
  ['2026-05-11 19:05:00', -45, '支', '全家便利店', '便利店'],
];

function sheetWorkbook({ cover = false } = {}) {
  const wb = XLSX.utils.book_new();
  if (cover) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['某某银行对账单'], ['导出时间', '2026-06-01']]), '封面');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([SHEET_HEAD, ...SHEET_ROWS]), '明细');
  return wb;
}

function tsvText() {
  return [SHEET_HEAD.join('\t'), ...SHEET_ROWS.map(r => r.join('\t'))].join('\r\n') + '\r\n';
}

function gbkCsvText() {
  return ['交易日期,交易金额,收/支,交易对方,备注',
    '2026-05-02 10:12:33,18.50,支出,星巴克咖啡,餐饮',
    '2026-05-03 09:00:00,3200.00,收入,某某科技有限公司,代发工资'].join('\r\n') + '\r\n';
}

// 银行官网的「xls」常常是 HTML 表格：扩展名骗人，靠 xlsx 的嗅探兜底
const HTML_FAKE_XLS = '<html><body><table><tr><th>交易日期</th><th>交易金额</th><th>收/支</th><th>交易对方</th></tr>' +
  '<tr><td>2026-05-02</td><td>18.50</td><td>支</td><td>星巴克咖啡</td></tr>' +
  '<tr><td>2026-05-03</td><td>3200.00</td><td>收</td><td>某某科技有限公司</td></tr></table></body></html>';

// 压缩包里的非表格格式：OFX 在外层、GBK CSV 在嵌套的内层包里
function archiveOfxAndCsv(ofxBytes, csvBytes) {
  const inner = zipSync({ 'legacy-bank.csv': csvBytes });
  return zipSync({ 'bank.ofx': ofxBytes, 'backup-2026.zip': inner });
}

// 假 RAR：头不是 Rar!，应当登记错误而不是让整次扫描失败
function fakeRar() {
  const b = new Uint8Array(64);
  b.set([0x52, 0x61, 0x72, 0x21, 0x00, 0x07, 0x00, 0x42], 0);
  return b;
}

export {
  u8, gbk, latin1, utf8, ofxSgml, OFX_ROWS, OFX_ROWS_GROWN, qfxXml, QFX_ROWS, ofxLatin1,
  camt053, genericXml, notAStatementXml, sheetWorkbook, tsvText, gbkCsvText, HTML_FAKE_XLS,
  archiveOfxAndCsv, fakeRar,
};
