#!/usr/bin/perl
# signing-lock.pl <lock file> <command...>: runs the command holding an exclusive flock on the file, in this same process
# (exec) with the lock's descriptor left open, so the lock lasts while the command or anything it started still runs, and
# goes with the last of them however they end. Exits 75 at once if another holds it.
use strict;
use warnings;
use Fcntl qw(:flock F_GETFD F_SETFD FD_CLOEXEC);
my $file = shift or die "usage: signing-lock.pl <lock file> <command...>\n";
@ARGV or die "usage: signing-lock.pl <lock file> <command...>\n";
open(my $lock, '>>', $file) or die "signing-lock: $file: $!\n";
flock($lock, LOCK_EX | LOCK_NB) or exit 75;
fcntl($lock, F_SETFD, fcntl($lock, F_GETFD, 0) & ~FD_CLOEXEC) or die "signing-lock: $!\n";
exec { $ARGV[0] } @ARGV or die "signing-lock: $ARGV[0]: $!\n";
