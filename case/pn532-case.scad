// Case for a PN532 V3 module + CH340G USB-TTL converter.
// SPDX-License-Identifier: MIT
//
// The CH340G lies in a cradle on the floor with its USB plug through the wall.
// The PN532 sits on corner ledges right under the lid, components facing down.
// No screws, no supports. All sizes in mm: measure your modules first.

part = "assembly";   // "base" | "lid" | "assembly"

/* [PN532 board] */
pn_x = 42.7;         // edge that carries the 4-pin SCL/SDA/VCC/GND header
pn_y = 40.4;
pn_t = 1.6;
pn_gap = 0.5;        // clearance per side

/* [CH340G board] */
ch_len = 40;         // PCB length inside the case, without plug and pins
ch_w   = 16;
ch_t   = 1.6;
ch_gap = 0.3;
usb_w  = 12.8;       // opening for the 12 mm wide USB-A plug
usb_h  = 5.2;        // opening above the PCB surface

/* [Case] */
plugs  = false;      // false: compact, wires soldered to the pins
                     // true: bigger, jumper wires stay plugged in
in_x   = plugs ? 64 : 49.5;
in_h   = plugs ? 26 : 14.4;
wall   = 2;
floor_t = 1.2;
lid_t  = 1.2;        // thin, the antenna is right below it
solder = 1.2;        // space above the PN532 for solder joints
lap    = 3;          // lid skirt depth
fit    = 0.15;       // lid clearance per side; raise it if the lid is too tight
r      = 3.5;

/* [Hidden] */
$fn = 48;
e = 0.01;
in_y  = pn_y + 2*pn_gap;
pn_z  = in_h - solder - pn_t;     // underside of the PN532
pn_x0 = in_x - pn_x - 2*pn_gap;
ch_z  = 1.8;                      // underside of the CH340G
ch_y  = 2.5 + ch_w/2;             // centre line of the CH340G
step  = wall/2;

// Rounded box, grown by g around the inner cavity
module rbox(g, h) {
    linear_extrude(h) translate([-g, -g])
        offset(r - wall + g) offset(-(r - wall + g))
            square([in_x + 2*g, in_y + 2*g]);
}

// Corner ledge with a 45 degree underside, on the y = 0 wall
module ledge(len = 6, d = 2.2) {
    rotate([90, 0, 90]) linear_extrude(len)
        polygon([[-e, 0], [d, 0], [d, -0.8], [-e, -0.8 - d]]);
}

module pn_mount() {
    for (m = [0, 1]) translate([0, m*in_y, pn_z]) mirror([0, m, 0]) {
        translate([pn_x0, 0, 0]) ledge();
        translate([in_x - 6, 0, 0]) ledge();
        // stops the board from sliding toward the USB side
        translate([pn_x0 - 2, 0, 0]) {
            ledge(2 + e);
            translate([0, -e, -e]) cube([2, 2.2, pn_t]);
        }
    }
}

module cradle() {
    half = ch_w/2 + ch_gap;
    translate([0, ch_y, 0]) {
        for (x = [6, ch_len - 8])
            translate([x, -half, -e]) cube([2, 2*half, ch_z + e]);
        for (s = [-1, 1]) scale([1, s, 1]) {
            translate([3, half, -e]) cube([ch_len - 6, 1.4, ch_z + ch_t]);
            // snap lip
            translate([ch_len - 14, half, 0]) rotate([90, 0, 90]) linear_extrude(8)
                polygon([[0, ch_z], [1.4, ch_z], [1.4, ch_z + ch_t + 1.8],
                         [0.6, ch_z + ch_t + 1.8], [-0.6, ch_z + ch_t + 0.8], [0, ch_z + ch_t + 0.2]]);
        }
        // rear stop: takes the push when the USB is plugged in
        translate([ch_len + ch_gap, -half, -e]) cube([2.5, 2*half, ch_z + ch_t - 0.3]);
    }
}

// Snap ridge shared by the base (groove) and the lid (bump)
module ridge(g, d) {
    for (y = [-step - g, in_y + step + g])
        translate([in_x/2 - 12, y, in_h - lap/2]) rotate([0, 90, 0])
            cylinder(r = d, h = 24, $fn = 4);
}

module base() {
    difference() {
        union() {
            translate([0, 0, -floor_t]) rbox(wall, floor_t + in_h - lap);
            translate([0, 0, -floor_t]) rbox(step, floor_t + in_h);
        }
        rbox(0, in_h + 1);
        translate([-wall - 1, ch_y - usb_w/2, ch_z - 0.5])
            cube([wall + 2, usb_w, ch_t + usb_h + 0.5]);
        ridge(0, 0.5);
        // fingernail notch for opening the lid
        translate([in_x + step + 0.2, in_y/2 - 7, in_h - lap - 1.2]) cube([wall, 14, 1.2 + e]);
    }
    intersection() {
        union() { pn_mount(); cradle(); }
        translate([0, 0, -1]) rbox(0.5, in_h + 1);
    }
}

module lid() {
    difference() {
        translate([0, 0, in_h - lap + 0.1]) rbox(wall, lap - 0.1 + lid_t);
        translate([0, 0, in_h - lap - 1]) rbox(step + fit, lap + 1);
        // contactless mark, centred over the antenna
        translate([pn_x0 + pn_gap + pn_x/2 - 7, in_y/2, in_h + lid_t - 0.3])
            linear_extrude(1) for (a = [4, 9, 14]) intersection() {
                difference() { circle(a + 0.8); circle(a - 0.8); }
                polygon([[0, 0], [30, 30], [30, -30]]);
            }
    }
    ridge(fit, 0.4);
    // pads that hold the PN532 down by its corners
    for (x = [pn_x0 + 1.5, in_x - 4], y = [1, in_y - 3.5])
        translate([x, y, in_h - solder + 0.15]) cube([2.5, 2.5, solder]);
}

// Simplified modules, for the preview and the collision check only
module boards() {
    color("firebrick") translate([pn_x0 + pn_gap, pn_gap, pn_z + 0.02]) cube([pn_x, pn_y, pn_t]);
    pins = plugs ? 16.5 : 11;
    color("#222") translate([pn_x0 + 18, in_y - 5.5, pn_z - pins]) cube([10.2, 2.5, pins]);
    color("#222") translate([pn_x0 + 4, 5, pn_z - 3.2]) cube([pn_x - 8, pn_y - 12, 3.2]);
    color("#234") translate([0.1, ch_y - ch_w/2, ch_z + 0.02]) cube([ch_len, ch_w, ch_t]);
    color("silver") translate([-16, ch_y - 6, ch_z + ch_t + 0.1]) cube([28, 12, 4.5]);
    color("#222") translate([ch_len - 2, ch_y - 7.6, ch_z + ch_t + 0.1]) cube([plugs ? 19 : 10.5, 15.2, 2.6]);
}

if (part == "base") translate([0, 0, floor_t]) base();
else if (part == "lid") translate([0, 0, in_h + lid_t]) rotate([180, 0, 0]) lid();
else if (part == "check") intersection() { union() { base(); lid(); } boards(); }
else if (part == "check_lid") intersection() { base(); lid(); }
else { color("#e8e8ee") base(); boards(); color("#4a7dff") translate([0, 0, 20]) lid(); }
