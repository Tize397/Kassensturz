// Kassensturz – Kontoauszüge (PDF) lesen und mit Belegen und Fixkosten abgleichen
// Die Dateien werden in dieser Reihenfolge geladen und teilen sich ihre Namen:
// daten.js → erkennung.js → konto.js → ki.js → ansichten.js → app.js
// Alles läuft auf dem Handy. Gespeichert werden nur übernommene Umsätze (Datum, Händler, Betrag, Kategorie),
// nie IBAN, Kontonummer, Name oder Adresse aus dem Auszug.
'use strict';

/* ---------- 1. Text mit Positionen aus der PDF ---------- */
async function pdfPages(doc,maxPages){
  const out=[],n=Math.min(doc.numPages,maxPages||40);
  for(let i=1;i<=n;i++){
    const pg=await doc.getPage(i),vp=pg.getViewport({scale:1}),tc=await pg.getTextContent(),items=[];
    for(const it of tc.items){
      if(!it.str||!it.str.trim())continue;const t=it.transform;
      // gedrehter Text (z. B. senkrechte Kennungen am Rand) gehört nicht zur Tabelle
      items.push({s:it.str,x:t[4],y:vp.height-t[5],w:it.width||0,h:Math.abs(t[3])||Math.abs(t[1])||10,rot:Math.abs(t[1])>0.01||Math.abs(t[2])>0.01});
    }
    out.push({w:vp.width,h:vp.height,items});
    setProgress('Lese Kontoauszug …',i/n);
  }
  return out;
}
// Zeilen bilden, innerhalb einer Zeile benachbarte Wörter zu Zellen zusammenfassen
function pdfLines(page){
  const its=page.items.filter(i=>!i.rot).slice().sort((a,b)=>a.y-b.y||a.x-b.x),lines=[];
  for(const it of its){
    let L=lines[lines.length-1];
    if(!L||Math.abs(L.y-it.y)>Math.min(L.h,it.h)*0.55){L={y:it.y,h:it.h,items:[]};lines.push(L)}
    L.items.push(it);if(it.h>L.h)L.h=it.h;
  }
  for(const L of lines){
    L.items.sort((a,b)=>a.x-b.x);const cells=[];
    for(const it of L.items){
      const c=cells[cells.length-1],gap=c?it.x-c.x2:1e9;
      if(c&&gap<L.h*0.9){c.s+=(gap>L.h*0.12&&!/\s$/.test(c.s)?' ':'')+it.s;c.x2=Math.max(c.x2,it.x+it.w)}
      else cells.push({s:it.s,x:it.x,x2:it.x+it.w});
    }
    cells.forEach(c=>c.s=c.s.replace(/\s+/g,' ').trim());
    L.cells=cells.filter(c=>c.s);L.text=L.cells.map(c=>c.s).join(' ');
  }
  return lines.filter(L=>L.cells.length);
}

/* ---------- 2. Bausteine: Datum, Betrag, Spaltenköpfe ---------- */
const MONTHS_IN={jan:1,feb:2,'mär':3,maer:3,mar:3,apr:4,mai:5,may:5,jun:6,jul:7,aug:8,sep:9,okt:10,oct:10,nov:11,dez:12,dec:12};
function stmtDate(s,defY){
  s=String(s||'').trim();let m,d,mo,y;
  if((m=s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})?(?![\d,])/))){d=+m[1];mo=+m[2];y=m[3]?(m[3].length===2?2000+ +m[3]:+m[3]):defY}
  else if((m=s.match(/^(\d{4})-(\d{2})-(\d{2})/))){y=+m[1];mo=+m[2];d=+m[3]}
  else if((m=s.match(/^(\d{1,2})\.?\s+([A-Za-zÄä]{3})[a-zä]*\.?\s+(\d{4})/))){d=+m[1];mo=MONTHS_IN[m[2].toLowerCase()];y=+m[3]}
  else if((m=s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/))){mo=MONTHS_IN[m[1].toLowerCase()];d=+m[2];y=+m[3]}
  if(!m||!mo||mo>12||!d||d>31||!y)return null;
  return {iso:y+'-'+pad(mo)+'-'+pad(d),len:m[0].length,noYear:!m[3]&&/^\d/.test(s)&&!/^\d{4}/.test(s)};
}
// Beträge: deutsch (1.234,56) und englisch (1,234.56); Vorzeichen vorne, hinten oder als S/H
const AMT_DE=/^([-+−–]\s?)?(?:€\s?|EUR\s)?(\d{1,3}(?:[. ]\d{3})+|\d+),(\d{2})(?:\s?(?:€|EUR))?(?:\s?([-+SH]))?\s*[¹²³⁴⁵⁶⁷⁸⁹*]?$/;
const AMT_EN=/^([-+−–]\s?)?(?:€\s?|EUR\s)?(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?:\s?(?:€|EUR))?(?:\s?([-+]))?\s*[¹²³⁴⁵⁶⁷⁸⁹*]?$/;
function stmtAmt(s,en){
  const m=String(s||'').trim().match(en?AMT_EN:AMT_DE);if(!m)return null;
  const v=+(m[2].replace(/[., ]/g,'')+'.'+m[3]);
  let sign=0;if(m[1])sign=/[-−–]/.test(m[1])?-1:1;if(m[4])sign=m[4]==='-'||m[4]==='S'?-1:1;
  return {v,sign};
}
const H_DATE=/^(buchung(stag|sdatum)?|bu\.?\s?-?\s?tag|datum|date|buchungs-?\s?datum|transaktionsdatum|verbuchungsdatum|valuta)\b/i;
const H_TEXT=/(verwendungszweck|erl(ä|ae)uterung|vorgang|beschreibung|description|buchungstext|umsatzart|empf(ä|ae)nger|auftraggeber|details)/i;
const H_DEBIT=/\b(soll|ausgang|ausgehend|belastung|money\s*out|paid\s*out|abgang|ausgaben)\b/i;
const H_CREDIT=/\b(haben|eingang|eingehend|money\s*in|paid\s*in|zugang|einnahmen)\b/i;
const H_SIGNED=/^(betrag|umsatz|amount)\b/i;
const H_BAL=/^(saldo|kontostand|balance|neuer saldo)\b/i;
// Spaltenköpfe in Wortgruppen zerlegen; eng stehende Köpfe wie „Betrag Soll EUR Betrag Haben EUR“ trennen
function headPhrases(L){
  const words=[];
  for(const it of L.items){const parts=it.s.split(/(\s+)/);let off=0;const n=it.s.length||1;
    for(const p of parts){if(p.trim())words.push({s:p,x:it.x+it.w*off/n,x2:it.x+it.w*(off+p.length)/n});off+=p.length}}
  const out=[];
  for(const w of words){
    const c=out[out.length-1],gap=c?w.x-c.x2:1e9,prev=c?c.s.split(' ').pop():'';
    const startsNew=/^(betrag|umsatz|soll|haben|ausgang|eingang|saldo|kontostand|balance|money|amount)$/i.test(w.s)&&!/^(betrag|money|neuer|alter)$/i.test(prev);
    if(c&&gap<L.h*0.9&&!startsNew){c.s+=' '+w.s;c.x2=w.x2}else out.push({s:w.s,x:w.x,x2:w.x2});
  }
  return out;
}
function findHeader(lines){
  for(const L of lines){
    if(L.cells.length<2&&L.items.length<2)continue;
    let date=null,text=null,bal=null;const amts=[];
    for(const c of headPhrases(L)){
      const s=c.s;
      if(!date&&H_DATE.test(s)&&!H_TEXT.test(s)){date=c;continue}
      if(H_TEXT.test(s)){text=text||c;continue}
      if(H_DEBIT.test(s))amts.push({x:c.x,x2:c.x2,t:'d'});
      else if(H_CREDIT.test(s))amts.push({x:c.x,x2:c.x2,t:'c'});
      else if(H_SIGNED.test(s))amts.push({x:c.x,x2:c.x2,t:'s'});
      else if(H_BAL.test(s))bal={x:c.x,x2:c.x2};
    }
    if(date&&amts.length&&(text||L.cells.length>=3)){
      const en=/\b(date|description|money|amount|balance|paid)\b/i.test(L.text);
      return {y:L.y,h:L.h,dateX:date.x,dateX2:date.x2,textX:text?text.x:date.x2+8,amts,bal,en};
    }
  }
  return null;
}
const ST_SALDO=/(alter|neuer|anfangs|end)\s*-?\s*saldo|kontostand|saldo\s*(vom|am|per|alt|neu)|\b(ü|ue)bertrag\b|zwischensumme|summe\s+(soll|haben|der)|opening balance|closing balance|balance (brought|carried)|start(ing)? balance|end(ing)? balance/i;
const ST_FOOT=/(seite\s*\d+\s*(von|\/)\s*\d+|page\s*\d+\s*of\s*\d+|^\s*iban\b|\bbic\b|kontoauszug\s*nr|sitz\s+der|vorstand|aufsichtsrat|handelsregister|amtsgericht|bitte\s+(beachten|pr(ü|ue)fen)|einlagensicherung|^\s*\d+\)\s|^\s*[¹²³]\s)/i;
const ST_TYPES=/^(echtzeit(ü|ue)berweisung|(ü|ue)berweisung|dauerauftrag\s*\/\s*terminue?berw\.?|dauerauftrag|terminue?berweisung|(sepa[- ])?(basis)?lastschrift|folgelastschrift|erstlastschrift|lastschrift|gutschrift(\s*aus\s*dauerauftrag)?|(sepa[- ])?gutschrift|gehalt\s*\/\s*rente|gehalt|lohn|rente|kartenzahlung(\s*girocard)?|karteneinsatz|kartenverf(ü|ue)gung|bargeldauszahlung|bargeldabhebung|barauszahlung|auszahlung|einzahlung|abschluss|entgelt|zinsen|r(ü|ue)ck(ü|ue)berweisung|retoure|storno|card payment|transfer|direct debit|top-up|exchange)\b\.?/i;

/* ---------- 3. Umsätze aus den Zeilen lesen ---------- */
function parseStatement(pages){
  // Jahr für Daten ohne Jahreszahl (z. B. „02.11.“): häufigstes vollständiges Jahr im Auszug
  const yc={};pages.forEach(p=>p.items.forEach(i=>{const m=String(i.s).match(/\b\d{1,2}\.\d{1,2}\.(20\d{2})\b/);if(m)yc[m[1]]=(yc[m[1]]||0)+1}));
  const defY=+(Object.entries(yc).sort((a,b)=>b[1]-a[1])[0]||[new Date().getFullYear()])[0];
  let hdr=null;const rows=[],meta=[];let found=0;
  pages.forEach((pg,pi)=>{
    const lines=pdfLines(pg),h=findHeader(lines);if(h){hdr=h;found++}
    if(!hdr){lines.forEach(L=>meta.push(L.text));return}
    let cur=null,lastY=-1e9;
    const close=()=>{if(cur&&cur.amt!=null)rows.push(cur);cur=null};
    for(const L of lines){
      if(h&&L.y<h.y-L.h*0.3){meta.push(L.text);continue}          // Seitenkopf
      if(h&&Math.abs(L.y-h.y)<L.h*0.3)continue;                   // Spaltenköpfe
      if(L.cells.every(c=>H_DATE.test(c.s)||H_TEXT.test(c.s)||H_SIGNED.test(c.s)||H_DEBIT.test(c.s)||H_CREDIT.test(c.s)||/^(valuta|wert(stellung)?|eur|€)$/i.test(c.s))){continue}
      if(ST_FOOT.test(L.text)){close();meta.push(L.text);continue}
      // Zellen einordnen: Datum links, Beträge in den Betragsspalten, Rest ist Text
      let date=null,amt=null,balAmt=null;const txt=[];
      const left=Math.min(hdr.dateX,hdr.textX)-25,dateFirst=hdr.dateX<=hdr.textX;
      const inDateCol=c=>c.x>=hdr.dateX-12&&c.x<Math.max(hdr.dateX+45,hdr.dateX2+10)&&(!dateFirst||c.x<hdr.textX-4);
      for(const c of L.cells){
        if(c.x2<left)continue;                                       // Rand links (z. B. senkrechte Kennungen)
        if(!date&&inDateCol(c)){const d=stmtDate(c.s,defY);if(d){date=d;let rest=c.s.slice(d.len).trim();
          const d2=stmtDate(rest,defY);if(d2)rest=rest.slice(d2.len).trim();   // Wertstellung direkt daneben
          if(rest)txt.push(rest);continue}}
        const a=stmtAmt(c.s,hdr.en);
        if(a){
          const inBal=hdr.bal&&Math.abs(c.x2-hdr.bal.x2)<30;
          let col=null,best=1e9;for(const k of hdr.amts){const dist=Math.abs(c.x2-k.x2);if(dist<best&&(dist<60||(c.x>=k.x-40&&c.x2<=k.x2+70))){best=dist;col=k}}
          if(inBal&&(!col||Math.abs(c.x2-hdr.bal.x2)<best)){balAmt=a;continue}
          if(col&&c.x>Math.max(hdr.textX,dateFirst?hdr.textX:hdr.dateX2)+20){let v=a.v;
            if(col.t==='d')v=-v;else if(col.t==='c')v=+v;else v=a.sign<0?-v:v;
            if(col.t!=='s'&&a.sign<0)v=-Math.abs(v);
            amt=(amt||0)+v;continue}
        }
        // weiteres reines Datum links vom Text (Wertstellung) oder in der Datumsspalte
        if(/^\d{1,2}\.\d{1,2}\.?(\d{2,4})?$/.test(c.s)&&((dateFirst&&c.x<hdr.textX-4)||inDateCol(c)))continue;
        txt.push(c.s);
      }
      const text=txt.join(' ').trim();
      if(ST_SALDO.test(text)){close();continue}
      const gap=L.y-lastY;lastY=L.y;
      if(date&&amt!=null){close();cur={bdate:date.iso,noYear:date.noYear,amt:r2(amt),lines:[text],page:pi,y:L.y};continue}
      if(cur&&gap<Math.max(L.h*2.8,28)){
        if(date&&cur.lines.length===1&&!cur.valuta){cur.valuta=date.iso;if(text)cur.lines.push(text);continue}
        if(date){close();cur={bdate:date.iso,noYear:date.noYear,amt:amt!=null?r2(amt):null,lines:[text],page:pi,y:L.y};continue}
        if(amt!=null&&cur.amt==null){cur.amt=r2(amt)}
        if(text)cur.lines.push(text);continue;
      }
      close();
      if(date)cur={bdate:date.iso,noYear:date.noYear,amt:amt!=null?r2(amt):null,lines:[text],page:pi,y:L.y};
      else if(text)meta.push(text);
    }
    close();
  });
  if(!found||!rows.length)return null;
  const metaText=meta.join('\n');
  return {bank:stmtBank(metaText),rows:rows.map(stmtRow),en:!!(hdr&&hdr.en)};
}
function stmtBank(t){
  const B=[['ING',/\bING\b|ING-DiBa/],['DKB',/\bDKB\b|Deutsche Kreditbank/i],['Sparkasse',/sparkasse/i],['Volksbank',/volksbank|raiffeisenbank|\bVR[- ]?Bank|\bPSD Bank/i],
    ['comdirect',/comdirect/i],['N26',/\bN26\b/],['Revolut',/revolut/i],['Commerzbank',/commerzbank/i],['Postbank',/postbank/i],['Deutsche Bank',/deutsche bank/i],
    ['Consorsbank',/consorsbank/i],['Santander',/santander/i],['Targobank',/targobank/i],['HypoVereinsbank',/hypovereinsbank|unicredit/i],['C24',/\bC24\b/],['Trade Republic',/trade republic/i]];
  const hit=B.find(([,re])=>re.test(t));return hit?hit[0]:'';
}

/* ---------- 4. Einen Umsatz verstehen: Art, Händler, Kaufdatum ---------- */
const loose=s=>s.split('').map(c=>c===' '?'\\s*':c.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\s?').join('');
const RE_SHOP=new RegExp(loose('Ihr Einkauf bei')+'\\s*(.+?)(?=\\s*(?:Mandat|Referenz|Gl(?:ä|ae)ubiger|End-?to-?End|Kundenref|$))','i');
const RE_CASH=/bargeld\s*(aus)?zahlung|bargeldabhebung|barauszahlung|geldautomat|\bGAA\b|cash\s*withdrawal|\bATM\b|auszahlung\s+(am\s+)?(gaa|automat)/i;
const RE_CARD=/\bVISA\b|mastercard|\bMC\b|girocard|kartenzahlung|karteneinsatz|kaufumsatz|google\s*pay|apple\s*pay|card payment|debitk/i;
const BANK_NAMES=[['Amazon Prime',/amzn\s*prime|amazon\s*prime|prime\s*video/i],['Amazon',/\bamazon\b|\bamzn\b/i],['LogPay',/log\s?pa\s?y/i],['Spotify',/spotify/i],
  ['Netflix',/netflix/i],['Disney+',/disney\s*plus|disneyplus/i],['Apple',/apple\.com|itunes/i],['Google',/google\s*(payment|\*|play)/i],['PayPal',/pay\s?pal/i],
  ['Deutsche Bahn',/db\s*(vertrieb|fernverkehr)|deutsche\s*bahn/i],['Lidl',/\blidl\b/i],['Aldi',/\baldi\b/i],['dm',/\bdm[- ]?(drogerie|markt|fil)/i]];
function bankName(s){
  s=String(s||'').split('//')[0].replace(/\s+/g,' ').trim();
  for(let k=0;k<3;k++)s=s.replace(/^(VISA|MC|MASTERCARD|GIROCARD|EC|KARTE|DEBIT|SEPA|PP\.\d+\.PP\s*\.?)\s+/i,'');
  s=s.replace(/\bsagt\s+danke\b/i,'').replace(/\s+\d[\d\-\/]{1,}$/,'').replace(/[,;.\/-]+$/,'').trim();
  s=s.replace(/\s*\b(GmbH(\s*(&|und)\s*Co\.?\s*(KG|oHG)?)?|mbH|AG|SE|KG|OHG|e\.?\s?K\.?|e\.?\s?V\.?|S\.?\s?à\s?r\.?\s?l\.?|S\.\s?a\.?\s?r\.?\s?l\.?|S\.?\s?A\.?|Ltd\.?|Inc\.?|a\s?\.\s?G\.?|Vertriebsgesel\s?lschaft|Vertriebsgesellschaft)(?=\s|$|,)/gi,'').replace(/\s{2,}/g,' ').replace(/[,;.\/-]+$/,'').trim();
  const up=s.replace(/[^A-Za-zÄÖÜäöüß]/g,''),caps=up&&up===up.toUpperCase();
  if(caps)s=s.toLowerCase().replace(/(^|[\s\-&\/(])([a-zäöü])/g,(m,a,b)=>a+b.toUpperCase()).replace(/\b(Der|Die|Das|Und|Am|Im|Von|Zu|Bei|The|Of)\b(?!$)/g,(m,w,i)=>i?w.toLowerCase():w);
  return s.slice(0,40).trim();
}
function canonName(s,extra){
  s=String(s||'');if(!s.trim())return '';
  const b=BANK_NAMES.find(([,re])=>re.test(s+' '+(extra||'')));if(b)return b[0];
  const known=MERCHANTS.find(m=>!m.generic&&m.re.test(s));if(known)return known.name;
  return bankName(s);
}
function stmtRow(r){
  const first=r.lines[0]||'',text=r.lines.join(' ').replace(/\s+/g,' ').trim();
  const tm=first.match(ST_TYPES);const type=tm?tm[0].replace(/\s+/g,' ').trim():'';
  let payee=tm?first.slice(tm[0].length).trim():first;
  if(!payee&&r.lines[1])payee=r.lines[1];
  // Händler: echter Händler hinter PayPal & Co., bekannte Namen, sonst gesäuberter Empfänger
  let merchant='';const shop=text.match(RE_SHOP);
  if(shop)merchant=canonName(shop[1].split(/,\s*Ih\s?r\b/i)[0]);
  if(!merchant)merchant=canonName(payee,/amzn|amazon/i.test(payee)?text:'');
  if(!merchant)merchant=bankName(r.lines[1]||'')||type||'Umsatz';
  // Kaufdatum bei Kartenzahlungen (steht im Text, gebucht wird oft Tage später)
  let date=r.bdate;const bd=parseD(r.bdate);
  const pm=text.match(/(?:KAUFUMSATZ|BARGELDAUSZAHLUNG|GUTSCHRIFTSBELEG|AUSZAHLUNG|ABHEBUNG|Kartenzahlung|Kauf\s+vom|Umsatz\s+vom|ORIG\.?\s*DAT\w*|Datum)\s*:?\s*(\d{1,2})\.(\d{1,2})\.?(\d{2,4})?/i)
    ||text.match(/\b(\d{4})-(\d{2})-(\d{2})T\d{2}/)||text.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(?:um\s+)?\d{1,2}[:.]\d{2}/);
  if(pm){let y,mo,d;if(pm[0].includes('-')&&pm[1].length===4){y=+pm[1];mo=+pm[2];d=+pm[3]}else{d=+pm[1];mo=+pm[2];y=pm[3]?(pm[3].length===2?2000+ +pm[3]:+pm[3]):bd.getFullYear();if(!pm[3]&&mo>bd.getMonth()+1)y--}
    if(mo>=1&&mo<=12&&d>=1&&d<=31){const iso=y+'-'+pad(mo)+'-'+pad(d),dd=(bd-parseD(iso))/864e5;if(dd>=0&&dd<=20)date=iso}}
  const cash=RE_CASH.test(type+' '+payee+' '+text.slice(0,80));
  return {bdate:r.bdate,date,amount:Math.abs(r.amt),dir:r.amt<0?-1:1,type,payee:payee.slice(0,80),merchant:cash&&r.amt<0?'Bargeld abgehoben':merchant,text:text.slice(0,240),
    card:RE_CARD.test(text),cash,valuta:r.valuta||''};
}

/* ---------- 5. Abgleich mit Belegen, Fixkosten und früheren Importen ---------- */
const stmtHash=r=>r.bdate+'|'+(r.dir*r.amount).toFixed(2)+'|'+normKey(r.payee+' '+r.text).slice(0,40);
const STOPW=new Set(['GMBH','BANK','EUROPE','DEUTSCHLAND','SERVICES','FINANCIAL','PAYMENTS','LASTSCHRIFT','GUTSCHRIFT','MANDAT','REFERENZ','VERTRAG','KUNDE','RECHNUNG','STUTTGART','BERLIN','MÜNCHEN','HAMBURG','KÖLN','FRANKFURT']);
const sigWords=s=>String(s||'').toUpperCase().replace(/[^A-ZÄÖÜß ]+/g,' ').replace(/Ä/g,'AE').replace(/Ö/g,'OE').replace(/Ü/g,'UE').replace(/ß/g,'SS').split(' ').filter(w=>w.length>=4&&!STOPW.has(w));
function stmtFixed(row){
  const mk=normKey(row.merchant),learned=(state.rules.bankFix||{})[mk];
  const kind=row.dir<0?'out':'in',ym=row.date.slice(0,7);
  const pool=state.fixed.filter(f=>!f.example&&(f.kind||'out')===kind&&f.interval!==0);
  if(learned){const f=pool.find(x=>x.id===learned);return {f:f||null,learned:true,score:9}}
  const words=new Set(sigWords(row.payee+' '+row.merchant+' '+row.text.slice(0,120)));
  let best=null,score=0;
  for(const f of pool){
    const nm=sigWords(f.name).some(w=>words.has(w)),am=Math.abs((+f.amount||0)-row.amount)<0.005,act=activeIn(f,ym);
    let s=0;
    const dv=Math.abs((+f.amount||0)-row.amount)/Math.max(row.amount,0.01);
    // genau gleicher Betrag mit Name: sicher. Gleicher Betrag als Lastschrift/Dauerauftrag: fast sicher.
    // Gleicher Name, Betrag leicht geändert (z. B. neuer Abschlag): wahrscheinlich.
    if(nm&&am)s=4;
    else if(am&&!row.card&&row.amount>=5&&/lastschrift|dauerauftrag|(ü|ue)berweisung|gutschrift|gehalt|lohn|rente|direct debit|transfer/i.test(row.type||row.text))s=3;
    else if(nm&&dv<=0.2)s=2.8;else if(nm&&dv<=0.5)s=1.5;
    if(s&&act)s+=0.5;
    if(s>score){score=s;best=f}
  }
  return best?{f:best,learned:false,score}:null;
}
function stmtSeen(){
  const seen=new Set(Object.keys(state.bankSeen||{}));
  state.receipts.forEach(r=>{if(r.bank)seen.add(r.bank)});state.fixed.forEach(f=>{if(f.bank)seen.add(f.bank)});
  return seen;
}
function stmtCat(row){
  const name=row.merchant,all=(row.payee+' '+row.merchant+' '+row.text.slice(0,100));
  const mi=merchantInfo(name);if(mi.cat)return mi.cat;
  const k=keywordCat(normKey(name));if(k)return k;
  const has=c=>state.categories.some(x=>x.id===c);
  const R=[['versich',/versicherung|versicherer|krankenversicherung|haftpfl|rechtsschutz|debeka|huk[- ]coburg|allianz|\bergo\b|signal iduna|\baxa\b|\bwgv\b/i],
    ['vertraege',/telecom|telekom|vodafone|\bo2\b|1\s?(&|\+|und)\s?1|congstar|spotify|netflix|disney|prime|apple\.com|itunes|\babo\b|mitglied|rundfunk|beitragsservice|fitness|studio/i],
    ['wohnen',/miete|vermiet|hausverwaltung|wohnungsbau|immobilien|immo\s?bilien|nebenkosten|abschlag\s*(strom|gas)|\bstrom\b|\bgas\b|wasser|w(ä|ae)rme|stadtwerke|energie/i],
    ['mobil',/tankstelle|parken|parkhaus|bahn|ticket|logpay|\bvvs\b|\bmvv\b|scooter|car\s?wash|\bwash\b|autoservice|\bkfz\b|werkstatt|tier\b|\bbolt\b|\buber\b/i],
    ['gesund',/apotheke|arzt|praxis|klinik|physio|optik/i],['essen',/b(ä|ae)cker|baecker|restaurant|pizzeria|caf(e|é)|\bbar\b|imbiss|lieferando|wolt|supermarkt|markt\b/i]];
  for(const [c,re] of R)if(has(c)&&re.test(all))return c;
  return '';
}
function makeStmtDraft(st){
  const seen=stmtSeen(),used=new Set();
  // Fixkosten zuordnen: beste Treffer zuerst, jede Fixkosten-Position höchstens einmal pro Monat
  const fxs=st.rows.map(r=>r.cash&&r.dir<0?null:stmtFixed(r)),taken=new Set();
  st.rows.map((r,i)=>i).filter(i=>fxs[i]).sort((a,b)=>fxs[b].score-fxs[a].score).forEach(i=>{const x=fxs[i];if(!x.f||x.learned)return;
    const key=x.f.id+'|'+st.rows[i].date.slice(0,7);if(taken.has(key))fxs[i]=null;else taken.add(key)});
  const rows=st.rows.map((r,ri)=>{
    const h=stmtHash(r),o={h,date:r.date,bdate:r.bdate,amount:r.amount,dir:r.dir,merchant:r.merchant,payee:r.payee,type:r.type,text:r.text,card:r.card,cat:'',kind:'out',g:'neu',note:''};
    if(seen.has(h)){o.g='done';o.kind='skip';return o}
    if(r.cash&&r.dir<0){o.g='cash';o.kind='cash';return o}
    const fx=fxs[ri];
    if(fx){o.g='fixed';o.kind='fixed';
      if(fx.f){o.fixId=fx.f.id;o.note=`Fixkosten „${fx.f.name}“`+(Math.abs((+fx.f.amount||0)-r.amount)>=0.005?`: geplant ${fmt(fx.f.amount)}, ${r.dir<0?'abgebucht':'eingegangen'} ${fmt(r.amount)}. Betrag unter „Planen“ anpassen?`:'');if(Math.abs((+fx.f.amount||0)-r.amount)>=0.005)o.diff=true}
      else o.note='Als Fixkosten gemerkt';
      return o}
    // schon als Beleg erfasst? Gleicher Betrag, Datum passt (±4 Tage)
    const lo=addDays(r.date,-4),hi=addDays(r.date,4);
    const dup=state.receipts.find(x=>!x.example&&!x.bank&&!used.has(x.id)&&x.date>=lo&&x.date<=hi&&Math.abs(Math.abs(rTotal(x))-r.amount)<0.005&&(!!x.refund===(r.dir>0)));
    if(dup){used.add(dup.id);o.g='dup';o.kind='skip';o.note=`Beleg ${dup.merchant} vom ${fmtD(dup.date)}`;return o}
    if(r.dir>0){
      const refundish=/gutschriftsbeleg|erstattung|r(ü|ue)ckerstattung|retoure|storno|r(ü|ue)ckzahlung|refund|gutschrift.*rechnung|rechnung|guthaben/i.test(r.text)||(r.card)||!!MERCHANTS.find(m=>m.re.test(r.merchant))||!!state.rules.merchants[normKey(r.merchant)];
      o.kind=refundish?'refund':'income';
    }
    o.cat=o.kind==='income'?'':stmtCat(r);
    return o;
  });
  const ds=rows.map(r=>r.bdate).sort();
  return {kind:'stmt',items:[],bank:st.bank||'',from:ds[0]||'',to:ds[ds.length-1]||'',rows,skel:st.skel||''};
}
const STMT_KINDS={out:'Ausgabe',refund:'Erstattung',income:'Einnahme',fixed:'Fixkosten (schon geplant)',cash:'Bargeld (nicht zählen)',skip:'Überspringen'};

/* ---------- 6. Anonymer Aufbau-Bericht (nur Entwickler-Werkzeuge) ---------- */
// Buchstaben werden zu x, Ziffern zu 0. Nur allgemeine Wörter von Kontoauszügen bleiben lesbar.
const SKEL_KEEP=new Set(('buchung buchungstag buchungsdatum valuta wert wertstellung datum verwendungszweck erläuterung erlaeuterung vorgang beschreibung buchungstext betrag umsatz soll haben ausgang eingang eur saldo kontostand neuer alter seite von '+
  'lastschrift gutschrift überweisung ueberweisung echtzeitüberweisung dauerauftrag terminueberw kartenzahlung girocard bargeldauszahlung visa mastercard kaufumsatz gutschriftsbeleg mandat referenz kontoauszug '+
  'date description money out in balance amount google apple pay paypal ihr einkauf bei übertrag summe zinsen entgelt abschluss gläubiger iban bic card payment transfer debit').split(' '));
function skelMask(s){return String(s).replace(/[A-Za-zÄÖÜäöüßéè]+/g,w=>SKEL_KEEP.has(w.toLowerCase())?w:w.replace(/[A-ZÄÖÜ]/g,'X').replace(/[a-zäöüßéè]/g,'x')).replace(/\d/g,'0')}
function pdfSkeleton(pages){
  const out=[];
  pages.forEach((pg,pi)=>{out.push(`--- Seite ${pi+1} (${Math.round(pg.w)}×${Math.round(pg.h)})`);
    pdfLines(pg).forEach(L=>out.push(`y${Math.round(L.y)} `+L.cells.map(c=>`[${Math.round(c.x)}-${Math.round(c.x2)}] ${skelMask(c.s)}`).join('  ')));
    const r=pg.items.filter(i=>i.rot).length;if(r)out.push(`(${r} gedrehte Textstücke ausgelassen)`)});
  return out.join('\n');
}
