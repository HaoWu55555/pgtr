#!/bin/sh
# PID 1 of a guest on the native VM backend, run by vm-tr's initrd (vm-tr run --init): puts pgtr's disks and
# its run folder where src/guest.ts expects them, runs /ctl/guest.sh and powers off. vda is the OS layer, the
# last disk is the data disk, one in between is the WAL disk.
export PATH=/bin:/sbin
/bin/busybox --install -s /bin
R=/newroot
off() { sync; poweroff -f; sleep 60; }
die() { echo "[init] $*"; off; }

for d in /dev/vd?; do DATA=$d; done
[ -b "$DATA" ] && [ "$DATA" != /dev/vda ] || die "missing a disk: $(ls /dev/vd*)"
mkdir -p /lower /data $R
mount -t ext4 -o ro,noload /dev/vda /lower || die "can't mount the OS layer"
# Only for a file pgtr has just made. Label and reserve are as in unkernel's template.
if [ -f /ctl/mkfs ]; then
  mount -o bind /dev /lower/dev && chroot /lower /usr/sbin/mkfs.ext4 -q -L kwdata -m 0 "$DATA" && umount /lower/dev && rm /ctl/mkfs ||
    die "can't format the data disk"
fi
mount -t ext4 -o noatime,commit=1 "$DATA" /data || die "can't mount the data disk $DATA"
# The OS layer stays read-only; changes to / go where unkernel keeps them, on the data disk.
U=/data/distros/debian
mkdir -p $U/upper $U/work
mount -t overlay -o lowerdir=/lower,upperdir=$U/upper,workdir=$U/work,index=off,metacopy=off,uuid=null overlay $R || die "no overlay"
mkdir -p $R/ctl $R/data
mount -o bind /data $R/data
mount -o bind /ctl $R/ctl || die "can't mount /ctl"

# guest.sh knows its extra disk by unkernel's name.
[ "$DATA" = /dev/vdb ] || ln -s vdb /dev/wdb
mkdir -p /dev/pts /dev/shm
mount -t devpts devpts /dev/pts; mount -t tmpfs -o mode=1777 tmpfs /dev/shm
for d in proc sys dev dev/pts dev/shm; do mount -o bind /$d $R/$d; done
mount -t tmpfs -o mode=755 tmpfs $R/run; mount -t tmpfs -o mode=1777 tmpfs $R/tmp
# This VM's own network files, over the image's rather than in it: unkernel has different ones there.
hostname pgtr; printf '127.0.0.1\tlocalhost pgtr\n::1\tlocalhost\n' > /hosts; : > /resolv.conf
for f in hosts resolv.conf; do [ -e $R/etc/$f ] || : > $R/etc/$f; mount -o bind /$f $R/etc/$f; done
# As in the rootfs of vm-tr's scripts/make-guest.sh (MIT, Copyright (c) 2026 Hao Wu).
cat > /dhcp <<'EOF'
#!/bin/sh
case "$1" in
  deconfig) ip link set "$interface" up ;;
  bound | renew)
    ip addr flush dev "$interface"
    ip addr add "$ip/${mask:-24}" dev "$interface"
    for r in $router; do ip route replace default via "$r" dev "$interface"; break; done
    for d in $dns; do echo "nameserver $d"; done > /resolv.conf
    ;;
esac
EOF
chmod +x /dhcp
ip link set eth0 up; udhcpc -i eth0 -q -n -s /dhcp >/dev/null 2>&1 &

# A data disk grown by truncate; does nothing when the file system already fills it.
chroot $R /usr/sbin/resize2fs "$DATA" >/dev/null 2>&1

# SIGTERM (vm-tr passes on its own) stops through pgtr's path, which takes the time it needs.
trap ': > /ctl/stop' TERM
HOME=/root LANG=C.UTF-8 PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin chroot $R /bin/sh /ctl/guest.sh &
guest=$!
while kill -0 $guest 2>/dev/null; do wait $guest; done
# The Mac clones the image file as soon as this VM is gone, so the file system has to be closed.
kill -9 -1; sleep 0.05
for m in $(cut -d' ' -f2 /proc/mounts | grep "^$R/" | sort -r) $R; do umount $m; done
umount /data || { mount -o remount,ro /data || echo "[init] /data was still in use"; }
off
