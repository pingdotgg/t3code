export type LegacyTextEncoding = "gb18030" | "euc-kr";

let commonHangul: ReadonlySet<string> | undefined;
let commonHanzi: ReadonlySet<string> | undefined;

// Characters a text is likely to use, limited to the byte pairs GB2312 and KS X 1001 share (lead
// 0xB0-0xC8), where the same bytes are a Chinese character in one and a Hangul syllable in the other.
const COMMON_HANZI =
  "丁七三不丑且丘丛东丢两个丰串临丹丽举乃久么乎乏乐乔乘九买乱乳乾了二亏互井交产京亮亲人仁仅仆仇今介仍从仓付代令们件价任份仿企伏伐伙会传伦伯估伴但低何佛你佩佳例供侧侯侵便促俄俊俘保俩俱倍倒候借倾假偏健偶偿傅储催傲儒儿充光克免党入全八公六兰共关兵其具典兼内冈册冒军农冠冬冯冰冲决况冷冻净凉凌减凝几凡凤凭凯出击函刀分切刊划列刘刚创初判利别到券刺刻剂前剑剥剧剪副割力劝办功加劣动努劫励劲劳勃勉勒勤勾包匆化北匙匠匹区千半华卑单卖南博卜卡卢即却卵卷卿厂历厉厚去参叉及反发取变叛叠口古句另叫可号吃各合吉吊名后吕吗君否吧吨含启吵吹呆呈告呢呵呼命和咐咳哀品哈哥哦哩哪哭哼唇唉唤唱啊啦喉喊喘喝喷嘉嘛器囊回困固国圈地场均坏块坚坡垂埃埋城培基堆堡堪塞境墓墙墨壁壳处备复多够大夫夸夹夺奇奈奉奋契奔奖奥女奴奶奸好如妇妈妙妨妮妹妻姆姐姑娘娜婆婚媒嫁孔存孟季孤孩宁安宏官定宝客宫害家容宽宾寂寄密富寒察寸对导封将尔尖尘尝就尺尼尽尿局层居屈届屏履岂岗岛岸峰崇崩嵌川工巧巨差己巴币布帕帝带帮常帽幅幕干平年并幻广庆床库底店庙府庞废度康廉廊建开弃弄弗弟弥弱弹强归当录彩彭彻彼径待很律得德必忌忍忙快念忽怀怒怕怖怜急怪恋恐恒恢恨恩恭恰恶恼悄悔患您悲情惊惑惠惧惨惩惯愁感愤慈慌慕慢慧懂懒戈成戒或截戴户房扁才扑打扔扣扩扭扮扯扰扶批承技把抖抗抚抛抢护报披抱抵抹抽担拆拉拍拒拔拘拜拟拦拨括拳拼拿持挂按挡挤挥挨捏捕换据捷掉排掠接控措描插揭搞搬搭摆摩摸撒撤播操擎擦改攻放故敌敏救教敢敦敬敲斑斗料斤斥断方旁旅旗既日旦旧昂昆昌明昏春晃晋晨普景晴晶暖暗暴曲更曹曼朋服朗朝期木末本朴朵机权杆李材村杜杠来杯杰板极构林枚果枪架柏某染柔柜柠查柯柳柴标栏核根格桂框案档桥梁梅梦检棉棋棵楚楼概模横橙欠次欢欧欺款歉歌此步歧歼残段殿毁母每毒比毕毛毫民气氛求汇汉汗江池汽沉沟没河泉泊法泛泡波泥泪洁洛洞津洪活派流浅测济浑浓浩浪浮海润涵淡混清渐渠渡港渴湖溃溜滑滚满滤滴漂漏漠漫潘潜潮澳激灌火灭灯灰灵炉炮点炼烂烈烦热焦然煤燃爆爬爱爵父爸爹片版牌牛牢牧牵犯狂狐狗狠独狸狼猎猛猜猫率玛玫环玲玻班球理琴瑞璃瓜瓶甘甲电男画畅界留略番疆疗疯疲疾病痕癌登白百的皆皇皮盆监盒盖盗盘盟目盯盲盾眉看眠睛督瞧瞪矛短矮矿码破础确碍碰磁磨礼票祭祸禁福离秋科秒秘秦积称程稿穆究穷空穿窃窗立竞竟竭端笔符第笼等答策筹签简管箭篇篷簿籍米类粉粒粗粮粹精糊紧累繁纠红级纪纯纲纳纷纽练经绑结绕绘给络绝继绩绿缓编缝缠缴缺罗罚罢美群翅翠翰翻老考而耐耕耗耳聊联聚聪肉肌肚肝肠股肤肥肩肯肺胆背胖胞胡胶能脆脉脊脑脚脸腊腐腔腹膀膜臂臣臭航般舰舱船良艰艾节芬花芳苍苗若苦范茨茫茶草荐荒荡荣荷莉莫莱莲获菌菜菲萨落葛葡董蒂蒋蒙蓝蔽薄藏虎虑虫蛋蛮蜂蜜融街衡补表衬袋被裁裂裤裹覆见观规览觉角解触警计订认让记讲论访评词诚话诞该请诺读课调谅谋谨谱谷豆豪貌贝负贡财败货贫购贯贵贷贸费贺贾赋赌赐赔赖赛赤赫赴赶起趁超趋趣跌跑距跟跨跪路践踩躲车轨轮软轰轻较辅辆辈辉辑辞辨辩辱边辽达迁过迈近返还进连迟迪迫迷迹逆递逗逻逼遍道遣避邓那邦邻郎部郭都配酒酬酷采里量金鉴钢钩钮钱铃铭铰铺链锅锋锐错锚锦键锯镜长门闭闯间闷闹阁阔队防阶阿附际陆陈降除陪陵隆隔隶难集雇雕零雷霍露霸青静靛非靠面革韩顶顾顿颁领颇颈频颗额颤风飘飞餐饭饱饿馆馈马驰驱驳驾骂骑骗骨高鬼魂魔鲁鲍鸟鸡鸣鸿鹏鹿麦麻黄黎黑默鼓鼻齐齿龄龙";
const COMMON_HANGUL =
  "가각간갈감갑값강갖같개객갱거건걷걸검것게겠겨격겪견결겼경곁계고곧골곳공과관괄광괜교구국군굴굵권귀규균그극근글금급기긴길김깁깅깊까깔깜깨꺼껐께꼭꼴꾸꿀꿈뀌뀐뀔뀝끄끊끌끔끝나낙난날남납났낭낮내낸낼냄냅냈너널넓넘넣네넥넷녁년념녕노녹논놀농높놓뇌누눈눌뉴느는늘능니닌님닙닝다단닫달담답당닿대댓더덕던덜덮데덴델도독돈돌돕동되된될됨됩두둘둡뒤듈드득든듣들듦듬듭듯등디딧딩따딸땅때떠떤떻또똑뛰뛴뛸뜀뜁뜨뜻띄라락란랄람랍랑래랙랜램랩랫략량러런럴럼럽렇레렉렌렛려력련렬렴렵렸령례로록론롤롬롭롱뢰료룡루룬룰룹류률륨르른를름릅리릭린릴림립릿링마막만많말맛망맞맡매맨맹머먹먼멀멈멋메멘며면명몇모목몰몸못묘무묶문묻물뭇뮤뮬므미민밀밋밍및밑바박밖반받발밝밤밥방배백버번벌범법벗베벤벨벽변별병보복본볼봄봅봇봉부북분불붙뷰브블비빈빌빛빠빨빼뺀뺍뻐뽑뿐쁘사삭산살삼상새색샌샘생샷섀서석선설섬섯성세섹센셀셈셋셔션셨셸소속손솔솟송쇠쇼수숙순술숨숫쉬쉼쉽슈스슨슬습승시식신실싫심싱싶싸싹쌍쌓써썼쓰쓴쓸씁씨씩씬아악안앉않알암압았앙앞애액앨앱야약얇양어억언얻얼엄업없엇었에엔엘여역연열엶엽였영옆예오옥온올옮옴옵와완왔왕왜외왼요욕용우운울움웃워원월웠웨웹위유육윤율융으은을음응의이익인일읽잃임입있잊자작잔잘잠잡장재저적전절점접정제젝젠져졌조족존좁종좋좌죄주죽준줄줌줍중줘쥐즈즉즐즘증지직진질짐집징짚짜짝짧째쪼쪽찍차착찬찮찰참찼창찾채책챌챙처척천철첨첩첫청체쳇쳐초촉촌총최추축출춤춥충춰췄췌취츠측층치칙친칠침칩칭카칵캐캔캘캡커컨컬컴케켓켜켠켤켬켰코콘콜쿄쿠쿼퀘퀴큐크큰클큼큽키킬킵킹타탁탄탈탐탑태택탬탭터턴털테텍텐템토톡톤톱통퇴투툴튀튜트특튼틀티틱틸팀팁팅파판팔팝패팩팬퍼페펴편펼평포폭폰폴폼표푸푼풀품풍퓨프픈플피픽핀필핑하학한할함합핫항해핵핸햇했행향허헌험헤혀혁현혈협혔형혜호혼홀홈홍화확환활황회획횟효후훅훈훌훨휘휴흐흑흔흘흡흥희흰히힌힐힘힙";

// Pairs judged before the Chinese-or-Western count is final, so dense text is not scanned to its end.
const WESTERN_PAIR_BUDGET = 256;

const isLower = (byte: number) => byte >= 0x61 && byte <= 0x7a;
const isUpper = (byte: number) => byte >= 0x41 && byte <= 0x5a;

// How one GB18030 pair between ASCII bytes reads as Windows-1252, where an accented letter and the
// ASCII letter after it form such a pair: 2 when a letter follows ("Müller", "Über", "MÜLLER") or
// it is "°C"; 1 when it ends a word ("für", "Straße"), which GBK text does as often ("mutex鎖").
const westernPair = (before: number, lead: number, trail: number, after: number) => {
  if (lead === 0xb0)
    return (trail === 0x43 || trail === 0x46) && !isLower(after) && !isUpper(after) ? 2 : 0;
  const lowerLead =
    lead >= 0xdf || lead === 0x92 || lead === 0x9a || lead === 0x9c || lead === 0x9e;
  if (!lowerLead && lead < 0xc0) return 0;
  if (isLower(trail)) return isLower(after) ? 2 : lowerLead && isLower(before) ? 1 : 0;
  return !lowerLead && isUpper(after) && !isLower(before) ? 2 : 0;
};

// Nearly every CP949 (the `euc-kr` label) byte pair is also valid GB18030, so a decode that succeeds
// says nothing. The bytes are Korean only when they read as more ordinary Korean than Chinese;
// a tie, or a runtime without the Korean decoder, leaves GB18030 or neither.
export function createLegacyTextEncodingDetector() {
  const hangulSet = (commonHangul ??= new Set(COMMON_HANGUL));
  const hanziSet = (commonHanzi ??= new Set(COMMON_HANZI));
  const chinese = new TextDecoder("gb18030");
  let korean = (() => {
    try {
      return new TextDecoder("euc-kr", { fatal: true });
    } catch {
      return null;
    }
  })();
  let hangul = 0;
  let hanzi = 0;
  let budget = WESTERN_PAIR_BUDGET;
  let chinesePairs = 0;
  let westernPairs = 0;
  let wordFinalPairs = 0;
  let lead = 0;
  // Pairs that directly follow each other are judged together.
  let runPairs = 0;
  let runIsLetters = true;
  let runLead = 0;
  let runTrail = 0;
  let beforeRun = 0;
  // A run with a trail byte that is no ASCII letter is Chinese. Several pairs that all end in a
  // letter ("étés") occur in both, so they count for neither.
  const runKind = (after: number) =>
    !runIsLetters ? 3 : runPairs === 1 ? westernPair(beforeRun, runLead, runTrail, after) : 0;
  return {
    push(bytes: Uint8Array) {
      for (let index = 0; index < bytes.length && budget > 0; index++) {
        const byte = bytes[index]!;
        if (lead > 0) {
          const first = lead;
          lead = 0;
          if (byte >= 0x40 && byte !== 0x7f && byte !== 0xff) {
            runPairs++;
            runIsLetters &&= isLower(byte) || isUpper(byte);
            runLead = first;
            runTrail = byte;
            continue;
          }
          // A digit continues a four-byte character, which counts for neither.
          if (byte >= 0x30 && byte <= 0x39) continue;
          // No GB18030 character: an accented letter before a space or punctuation.
          westernPairs++;
          budget--;
        }
        if (byte > 0x80 && byte < 0xff) {
          lead = byte;
          continue;
        }
        if (runPairs > 0) {
          const kind = runKind(byte);
          if (kind === 3) chinesePairs += runPairs;
          else if (kind === 2) westernPairs++;
          else if (kind === 1) wordFinalPairs++;
          budget -= runPairs;
          runPairs = 0;
          runIsLetters = true;
        }
        beforeRun = byte;
      }
      if (!korean) return;
      let text;
      try {
        text = korean.decode(bytes, { stream: true });
      } catch {
        korean = null;
        return;
      }
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code < 0x80) continue;
        if (hangulSet.has(text[index]!)) hangul++;
        // Hanja, which Korean text rarely holds and most Chinese text decodes to.
        else if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) hanzi++;
      }
      for (const char of chinese.decode(bytes, { stream: true })) {
        if (char.charCodeAt(0) >= 0x80 && hanziSet.has(char)) hanzi++;
      }
    },
    /** Null when the bytes pushed so far read as neither, which is how Windows-1252 text shows. */
    encoding(): LegacyTextEncoding | null {
      if (korean && hangul > 1 && hangul > hanzi) return "euc-kr";
      const kind = runPairs > 0 ? runKind(0) : 0;
      const western = westernPairs + (kind === 2 ? 1 : 0);
      const wordFinal = wordFinalPairs + (kind === 1 ? 1 : 0);
      const chinese = chinesePairs + (kind === 3 ? runPairs : 0);
      // Word-final pairs alone never decide: a GBK name such as "file錯.txt" has nothing else.
      return western > 0 && western + wordFinal > chinese ? null : "gb18030";
    },
  };
}
