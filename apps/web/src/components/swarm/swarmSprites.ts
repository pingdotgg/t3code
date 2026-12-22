import type { SwarmBug } from "@t3tools/client-runtime/swarm";

/**
 * Each bug on a 12 by 12 grid. `B` is its colour, `D` and `L` a darker and lighter shade, `W` and
 * `P` the white and pupil of an eye, `w` a wing and `k` a leg, stripe or feeler.
 */
export const SWARM_SPRITES: Record<SwarmBug, { readonly colour: string; readonly rows: string }> = {
  bee: {
    colour: "#f2b632",
    rows: `
      ..k......k..
      ...k....k...
      ...BBBBBB...
      ..BBBBBBBB..
      wwBWWBBWWBww
      wwBWPBBPWBww
      wwBBBBBBBBww
      .wkkkkkkkkw.
      ..BBBBBBBB..
      ..kkkkkkkk..
      ...BBBBBB...
      .....kk.....`,
  },
  ladybug: {
    colour: "#e5484d",
    rows: `
      ..k......k..
      ...kkkkkk...
      ..kWWkkWWk..
      ..kWPkkPWk..
      .BBBBkkBBBB.
      kBBBBkkBBBBk
      .BkkBkkBkkB.
      kBkkBkkBkkBk
      .BBBBkkBBBB.
      kBBkBkkBkBBk
      ..BBBkkBBB..
      ....BkkB....`,
  },
  spider: {
    colour: "#8e6be8",
    rows: `
      k..........k
      .k..BBBB..k.
      k.kBBBBBBk.k
      .kBBBBBBBBk.
      kkBWWBBWWBkk
      ..BWPBBPWB..
      kkBBBBBBBBkk
      .kBBDDDDBBk.
      k.BBBBBBBB.k
      .k.BBBBBB.k.
      k...BBBB...k
      ............`,
  },
  beetle: {
    colour: "#2fa886",
    rows: `
      .....kk.....
      .....kk.....
      ...DDkkDD...
      ..DDDDDDDD..
      k.DWWDDWWD.k
      .kDWPDDPWDk.
      ..BBBDDBBB..
      kBBBBDDBBBBk
      .BLBBDDBBBB.
      kBLBBDDBBBBk
      ..BBBDDBBB..
      ...BBDDBB...`,
  },
  butterfly: {
    colour: "#4c9df0",
    rows: `
      ...k....k...
      BB..k..k..BB
      BBB.kkkk.BBB
      BLBBkWkWBBLB
      BLLBkPkPBLLB
      BLBBkkkkBBLB
      BBBBkkkkBBBB
      .BBB.kk.BBB.
      BBDB.kk.BDBB
      BDDB.kk.BDDB
      BBBB....BBBB
      .BB......BB.`,
  },
  ant: {
    colour: "#e0793a",
    rows: `
      k..........k
      .k........k.
      ..k.BBBB.k..
      ...BBBBBB...
      ..BWWBBWWB..
      ..BWPBBPWB..
      ..BBBBBBBB..
      ...BDDDDB...
      k..kBBBBk..k
      .kk.BBBB.kk.
      ...BBBBBB...
      ...BBBBBB...`,
  },
  fly: {
    colour: "#d653a5",
    rows: `
      ............
      ....kkkk....
      .BBBkkkkBBB.
      BLBBBkkBBBLB
      BBBPBkkBPBBB
      BBBBBkkBBBBB
      .BBBkkkkBBB.
      ww.kkDDkk.ww
      wwwkkkkkkwww
      wwwwkkkkwwww
      .www.kk.www.
      ..w......w..`,
  },
  snail: {
    colour: "#7fae3a",
    rows: `
      .k.k........
      .k.k..DDDD..
      .W.W.DBBBBD.
      LLLLDBBLLBBD
      LPLPDBLDDLBD
      LLLLDBLDBLBD
      LLLLDBBBBLBD
      .LLLDBLLLBBD
      .LLLLDBBBBD.
      .LLLLLDDDDL.
      ..LLLLLLLLLL
      ............`,
  },
  caterpillar: {
    colour: "#4cb86a",
    rows: `
      ..k....k....
      ...k..k.....
      ..BBBBBB....
      .BBBBBBBB...
      .BWWBBWWB...
      .BWPBBPWB...
      .BBBBBBBBDD.
      .BBDDDDBBDDD
      ..BBBBBBDDBB
      ..kDDDDkDBBB
      ...kDDk.kBBB
      ..........k.`,
  },
};
