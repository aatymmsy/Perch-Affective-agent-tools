/* Shared by desktop, the mobile patch and the embedded 栖居 model. */
(function () {
  'use strict';

  const groups = [
    ['总览与楼层', 'view', [
      ['overview', '家园总览', '三层住宅、阁楼和庭院都在视野里'],
      ['floor1', '一层总览', '这一层连着玄关、客餐厅、茶室和厨房'],
      ['floor2', '二层总览', '这一层有朝南画室、卧室和起居小厅'],
      ['floor3', '三层总览', '这一层有书房、影音室、健身房和宠物乐园'],
      ['attic', '阁楼', '斜屋顶下面有木地板和天窗'],
    ]],
    ['一层', 'room', [
      ['living', '客餐厅', '这里是家人日常起居和用餐共用的室内空间'],
      ['tea', '茶室', '有榻榻米、木格栅、低茶桌和坐垫'],
      ['kitchen', '中西厨', '有备餐中岛、木色橱柜和双开门冰箱'],
      ['elder', '长辈房', '有双人床、床头灯和阅读椅，从这里到庭院很近'],
      ['entry', '玄关', '有木质鞋柜、换鞋凳和伞架'],
      ['stairs1', '楼梯厅', '木踏步盘绕中央立柱，通向楼上'],
      ['laundry', '家政洗衣间', '两台滚筒洗衣设备旁有通长台面和吊柜'],
      ['bath1', '公共卫浴', '浅色石材搭配镜面、洗手台和淋浴区'],
    ]],
    ['二层', 'room', [
      ['studio', '朝南画室', '有三等分的南向木框窗、低窗台、画架和颜料'],
      ['master', '主卧', '有双人床、柔软的地毯和低低的床头灯'],
      ['wardrobe', '衣帽间', '挂衣区和开放层板围着中央的换衣凳'],
      ['bath2', '主卫', '有独立浴缸、梳洗台和大面镜子'],
      ['lounge', '起居小厅', '书架和双人沙发旁有阅读灯与宠物小窝'],
      ['guest21', '次卧一', '木床配有柔和的绿色床品，墙上挂着小画'],
      ['guest22', '次卧二', '有床具、挂画和一角绿植'],
      ['stairs2', '走廊与楼梯', '走廊连着画室和卧室，木踏步楼梯通向其他楼层'],
      ['bath-common', '共用卫浴', '起居层的共用卫浴里有洗手台、镜子和淋浴区'],
    ]],
    ['三层', 'room', [
      ['study', '恩达的书房', '有双屏工作台、工学椅和整面书架'],
      ['gym', '健身房', '窗边有跑步机，旁边是哑铃架和运动地垫'],
      ['pets', '宠物乐园', '有猫爬架、壁面跳台、猫窝和狗窝'],
      ['theater', '影音室', '沙发正对投影幕，两侧摆着落地音箱'],
      ['storage', '画材仓库', '画框和画布筒靠墙摆放，架上收着颜料和画材'],
      ['guest3', '备用客卧', '有双人床、床头柜和床边地毯'],
      ['stairs3', '楼梯与天台入口', '木质螺旋楼梯从这里通向天台'],
    ]],
    ['庭院与天台', 'outdoor', [
      ['garden', '庭院', '暖白影壁旁有三角梅，院里有步道和中式灯笼', 'view'],
      ['pond', '锦鲤池塘', '这里能看到池塘水面、锦鲤和周围的庭院植被'],
      ['rockery', '叠石跌水', '层叠的山石靠着院墙，水沿着跌水流向池塘'],
      ['pavilion', '庭院茶亭', '朱红柱和四角攒尖顶下摆着石桌、石凳'],
      ['bar', '竹林池塘角吧台', '三面玻璃外是竹林和池塘，吧台旁有藤面高凳和木阳台'],
      ['pool', '玻璃房泳池', '玻璃天窗下是泳池，南边有摆着躺椅的露天休息区'],
      ['garage', '双车位车库', '双车位车库带卷帘门，侧面的连廊通向家里'],
      ['roof', '天台', '阁楼两侧通往天台，廊架下有用餐和看星星的位置'],
    ]],
    ['屋盖与立面', 'facade', [
      ['roof-attic', '阁楼屋盖', '青灰筒瓦沿四条屋脊收向赤铜宝顶', 'roof', 'attic'],
      ['roof-pavilion', '茶亭屋盖', '茶亭的四角攒尖顶上有筒瓦、滴水瓦和翘角', 'roof', 'pavilion'],
      ['pavilion-eaves', '茶亭檐下', '从檐下能看见明椽和梁架', 'eaves'],
      ['facade-south', '南立面', '从南面可以看清房屋的外墙、窗洞和屋檐', 'facade', 'south'],
      ['facade-north', '北立面', '从北面看住宅的墙面、窗洞和屋盖轮廓', 'facade', 'north'],
      ['facade-east', '东立面', '从东面看住宅各层的窗洞和屋檐', 'facade', 'east'],
      ['facade-west', '西立面', '住宅西面保留大块实墙，给立面留白', 'facade', 'west'],
    ]],
    ['三角梅', 'flower', [
      ['flower-wall', '院门影壁三角梅', '三角梅沿院门影壁伸展，墙根有暖灯', 'flower', 'A'],
      ['flower-studio', '画室窗下三角梅', '从屋外看三角梅贴着画室的南向木框窗', 'flower', 'B'],
      ['flower-entry', '入口花池三角梅', '入口低矮的花池里有三角梅', 'flower', 'C'],
      ['flower-pavilion', '茶亭花枝', '三角梅花枝沿着茶亭的柱边伸展', 'flower', 'D'],
    ]],
  ];

  const places = Object.freeze(Object.fromEntries(groups.flatMap(([, groupKind, rows]) =>
    rows.map(([id, label, detail, kind = groupKind, target = id]) =>
      [id, Object.freeze({ label, detail, kind, target })]))));

  function fillSelect(select) {
    const document = select.ownerDocument;
    select.replaceChildren(...groups.map(([label, , rows]) => {
      const group = document.createElement('optgroup');
      group.label = label;
      for (const [id, name] of rows) {
        const option = document.createElement('option');
        option.value = id;
        option.textContent = name;
        group.append(option);
      }
      return group;
    }));
  }

  globalThis.MeijuQijuPlaces = Object.freeze({ places, fillSelect });
})();
