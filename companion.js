// Shared by the deck editor and host. Missing offline metadata is not evidence
// of a violation. Check the starting deck (including both partners) only.
const companionRules=(()=>{
  const entries=[
    ['Gyruda, Doom of Depths','UB','У всех карт чётная мановая ценность. Ноль — чётное число.'],
    ['Jegantha, the Wellspring','RG','Ни в одной мана-стоимости не повторяется один и тот же символ.'],
    ['Kaheera, the Orphanguard','WG','Каждое существо — Кошка, Элементаль, Кошмар, Динозавр или Зверь.'],
    ['Keruga, the Macrosage','UG','Только земли и карты с мановой ценностью 3 или больше.'],
    ['Lurrus of the Dream-Den','WB','Все перманенты имеют мановую ценность не больше 2.'],
    ['Obosh, the Preypiercer','BR','Только земли и карты с нечётной мановой ценностью.'],
    ['Umori, the Collector','BG','У всех неземельных карт должен быть общий тип карты.'],
    ['Zirda, the Dawnwaker','WR','У каждой карты перманента есть активируемая способность, включая мановые.'],
    ['Lutri, the Spellchaser','UR','В Commander запрещён именно как компаньон. В основной колоде и командной зоне разрешён.'],
    ['Yorion, Sky Nomad','WU','Требует на 20 карт больше минимума. В Commander должно быть ровно 100, поэтому условие невыполнимо.']
  ].map(([name,colors,text])=>({name,colors,text,key:name.split(/[ ,]/)[0]}))
  const fold=name=>name.trim().toLowerCase().replaceAll('’',"'")
  const byName=new Map(entries.map(e=>[fold(e.name),e]))
  const find=name=>typeof name==='string'?byName.get(fold(name)):undefined
  const basic=/^(?:(?:Snow-Covered )?(?:Plains|Island|Swamp|Mountain|Forest)|Wastes|Равнина|Остров|Болото|Гора|Лес|Пустоши)$/i
  const typeNames={'Артефакт':'Artifact','Существо':'Creature','Чары':'Enchantment','Земля':'Land','Битва':'Battle',
    'Племенной':'Kindred','Мгновенное заклинание':'Instant','Волшебство':'Sorcery','Tribal':'Kindred'}
  function facts(row){
    const m=row.meta||row
    let type=typeof m.frontType==='string'?m.frontType:typeof m.type==='string'?m.type:''
    if(!type&&basic.test(row.name.trim()))type='Basic Land'
    if(m.manual||type.includes('Tribal'))for(const [term,replacement] of Object.entries(typeNames))type=type.replace(term,replacement)
    const cost=typeof m.frontCost==='string'?m.frontCost:typeof m.cost==='string'?m.cost:''
    const land=/\bLand\b/i.test(type.split(' // ')[0])
    const symbols=cost.toUpperCase().match(/\{[^{}]+\}/g)||[]
    let mv=null
    if(typeof m.mv==='string'&&/^\d{1,3}$/.test(m.mv))mv=Number(m.mv)
    else if(!type.includes('//')&&!cost.includes('//')){
      if(land)mv=0
      else if(symbols.length&&cost.replace(/\{[^{}]+\}/g,'').trim()==='')
        mv=symbols.reduce((sum,s)=>sum+(/^\{\d+\}$/.test(s)?Number(s.slice(1,-1)):/^\{[XYZ]\}$/.test(s)?0:s.startsWith('{2/')?2:1),0)
    }
    return {m,type,land,symbols,mv}
  }
  function check(rows){
    const errors=[],manual=[],cards=rows.filter(r=>!r.companion),others=rows.filter(r=>r.companion)
    const c=others[0]
    if(!c)return {errors,manual}
    const entry=find(c.name),key=entry?.key
    if(others.length!==1||c.qty!==1||c.commander)errors.push('Нужен один компаньон в одном экземпляре, отдельно от командиров.')
    if(cards.some(r=>fold(r.name)===fold(c.name)))errors.push('Копия компаньона уже есть среди 100 карт.')
    if(!entry&&!/\bCompanion\b|Компаньон/i.test([c.meta?.keywords,c.meta?.oracle,c.keywords,c.oracle].filter(s=>typeof s==='string').join(' ')))
      errors.push('Укажите полное имя карты со способностью Companion.')
    if(key==='Lutri'||key==='Yorion')errors.push(entry.text)
    if(!entry)manual.push('Проверьте текст способности и цветовую идентичность.')
    const commanders=cards.filter(r=>r.commander).map(r=>r.meta||r)
    if(entry&&commanders.length&&commanders.every(m=>typeof m.color==='string'&&!m.manual)){
      const colors=commanders.map(m=>m.color).join('')
      if([...entry.colors].some(s=>!colors.includes(s)))errors.push(`Командиры не покрывают цвета компаньона (${entry.colors}).`)
    }else if(entry)manual.push(`Проверьте цвета командиров: нужны ${entry.colors}.`)
    let shared,unknown=0
    const review=[]
    for(const row of cards){
      const {m,type,land,symbols,mv}=facts(row)
      const permanent=/\b(Artifact|Creature|Enchantment|Land|Planeswalker|Battle)\b/i.test(type)
      const known=permanent||/\b(Instant|Sorcery)\b/i.test(type)
      let ok=true
      if(key==='Gyruda')ok=mv==null?null:mv%2===0
      if(key==='Obosh'||key==='Keruga')ok=land?true:!known||mv==null?null:key==='Obosh'?mv%2===1:mv>=3
      if(key==='Lurrus')ok=!known?null:!permanent?true:mv==null?null:mv<=2
      if(key==='Jegantha')ok=type.includes('//')||!symbols.length&&!land?null:new Set(symbols).size===symbols.length
      if(key==='Kaheera'&&(!known||/\bCreature\b/i.test(type))){
        const allowed=/\b(Cat|Elemental|Nightmare|Dinosaur|Beast)\b|Кошка|Элементаль|Кошмар|Динозавр|Зверь/i.test(type)||
          /\bchangeling\b|is every creature type/i.test(`${m.keywords||''} ${m.oracle||''}`)
        ok=allowed?true:!known||m.manual||type.includes('//')?null:false
      }
      if(key==='Zirda'&&(!known||permanent)&&!/\b(Plains|Island|Swamp|Mountain|Forest)\b/.test(type)&&
        !basic.test(row.name.trim())&&!/:/.test(m.oracle||'')){
        // A known vanilla permanent has no activation. Keywords such as
        // cycling and equip can imply one even without a printed colon.
        ok=known&&m.oracle===''&&!m.keywords&&!m.manual?false:null
      }
      if(key==='Umori'&&!land){
        const types=type.match(/\b(Artifact|Creature|Enchantment|Planeswalker|Battle|Instant|Sorcery|Kindred|Tribal)\b/g)
        if(!types)ok=null
        else shared=shared?shared.filter(t=>types.includes(t)):types
      }
      if(ok===null){unknown+=row.qty;review.push(row)}
      else if(!ok)errors.push(`${row.name} — не соответствует условию.`)
    }
    if(shared&&!shared.length)errors.push('Нет общего типа у неземельных карт.')
    if(unknown)manual.push(`Карт для ручной проверки: ${unknown}. Не хватает данных или нужно проверить способности.`)
    return {entry,errors,manual,review}
  }
  return {entries,find,check,facts}
})()
if(typeof module!=='undefined')module.exports=companionRules
