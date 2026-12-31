#define _GNU_SOURCE
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <sys/mount.h>
#include <sys/sysmacros.h>
#include <fcntl.h>
#include <unistd.h>
#include <time.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>

static void check(int ok, const char *what) {
  if (!ok) { fprintf(stderr,"FAIL %s: %s\n",what,strerror(errno)); exit(1); }
}
static long long ns(struct timespec t) { return t.tv_sec*1000000000LL+t.tv_nsec; }
static int same(struct stat a, struct stat b) {
  return a.st_dev==b.st_dev && a.st_ino==b.st_ino && a.st_size==b.st_size &&
    ns(a.st_mtim)==ns(b.st_mtim) && ns(a.st_ctim)==ns(b.st_ctim);
}
static void fence(int fd,int policy) {
  if (policy==1) check(fdatasync(fd)==0,"fdatasync");
  if (policy==2) check(syncfs(fd)==0,"syncfs");
}
static void setting(const char *path,const char *value) {
  int fd=open(path,O_WRONLY); check(fd>=0,"open cgroup control");
  check(write(fd,value,strlen(value))==(ssize_t)strlen(value),"write cgroup control");
  close(fd);
}
static void long_write(int direct_io,int policy) {
  const size_t size=direct_io ? 16*1024*1024 : 0x7ffff000;
  const unsigned bandwidth=direct_io ? 1048576 : 134217728;
  const char *path="/long-write";
  int fd=open(path,O_CREAT|O_RDWR|O_EXCL,0600); check(fd>=0,"long open");
  check(ftruncate(fd,size)==0,"long size");
  char byte='A';
  check(pwrite(fd,&byte,1,0)==1,"long head");
  check(pwrite(fd,&byte,1,size-1)==1,"long tail");
  check(fsync(fd)==0,"long initial sync");
  check(mkdir("/cgroup/slow",0700)==0,"mkdir slow cgroup");
  struct stat target; check(fstat(fd,&target)==0,"long device");
  char limit[128];
  snprintf(limit,sizeof(limit),"%u:%u wbps=%u",
    major(target.st_dev),minor(target.st_dev),bandwidth);
  setting("/cgroup/slow/io.max",limit);
  pid_t child=fork(); check(child>=0,"long fork");
  if(child==0) {
    alarm(120);
    char pid[32]; snprintf(pid,sizeof(pid),"%ld",(long)getpid());
    setting("/cgroup/slow/cgroup.procs",pid);
    char *source=mmap(NULL,size,PROT_READ,MAP_PRIVATE|MAP_ANONYMOUS,-1,0);
    check(source!=MAP_FAILED,"long source");
    int direct=open(path,O_WRONLY|(direct_io ? O_DIRECT : 0));
    check(direct>=0,"long child open");
    check(write(direct,source,size)==(ssize_t)size,"one long write");
    close(direct); _exit(0);
  }
  for(int tries=0;tries<10000;tries++) {
    check(pread(fd,&byte,1,0)==1,"long read head");
    if(byte==0) break;
    usleep(1000);
  }
  struct stat before,after,done;
  usleep(3200000);
  int status=0;
  int finished=waitpid(child,&status,WNOHANG)==child;
  int active_before=!finished;
  check(fstat(fd,&before)==0,"long before fence");
  struct timespec inspected; clock_gettime(CLOCK_REALTIME,&inspected);
  struct timespec fence_start,fence_end;
  clock_gettime(CLOCK_MONOTONIC,&fence_start);
  fence(fd,policy);
  clock_gettime(CLOCK_MONOTONIC,&fence_end);
  check(fstat(fd,&after)==0,"long after fence");
  char *copy=malloc(524288); check(copy!=NULL,"snapshot buffer");
  struct timespec read_start,read_end;
  clock_gettime(CLOCK_MONOTONIC,&read_start);
  for(size_t offset=0;offset<size;) {
    size_t count=size-offset<524288 ? size-offset : 524288;
    ssize_t n=pread(fd,copy,count,offset); check(n>0,"snapshot read");
    offset+=n; byte=copy[n-1];
  }
  clock_gettime(CLOCK_MONOTONIC,&read_end); free(copy);
  int old_tail=byte=='A';
  if(!finished) finished=waitpid(child,&status,WNOHANG)==child;
  int active_after=!finished;
  if(!finished) check(waitpid(child,&status,0)==child,"long wait");
  check(WIFEXITED(status)&&WEXITSTATUS(status)==0,"long child");
  fence(fd,policy); // The next final save fences again, after completion.
  check(fstat(fd,&done)==0,"long final stamp");
  int unchanged=same(after,done);
  printf("LONG_WRITE direct=%d policy=%d bytes=%zu wbps=%u active_before_fence=%d active_after_fence=%d old_tail_at_read=%d stamp_unchanged_after_completion=%d ctime_age_ms=%.3f fence_ms=%.3f full_inspection_ms=%.3f\n",
    direct_io,policy,size,bandwidth,active_before,active_after,old_tail,unchanged,
    (ns(inspected)-ns(before.st_ctim))/1e6,(ns(fence_end)-ns(fence_start))/1e6,
    (ns(read_end)-ns(read_start))/1e6);
  close(fd); check(unlink(path)==0,"long unlink");
  check(rmdir("/cgroup/slow")==0,"remove slow cgroup");
  check(!(active_after&&old_tail&&unchanged),"long write timestamp rule");
}

int main(int argc,char **argv) {
  (void)argv;
  setvbuf(stdout,NULL,_IONBF,0);
  struct utsname kernel; uname(&kernel);
  struct statfs fs; statfs("/",&fs);
  printf("KERNEL %s %s FS %lx\n",kernel.release,kernel.version,fs.f_type);
  check(fs.f_type==0xef53,"ext4");
  for(int policy=0;policy<3;policy++) {
    int fd=open("/mapped",O_CREAT|O_RDWR|O_TRUNC,0600);
    check(fd>=0,"open"); check(ftruncate(fd,4096)==0,"truncate");
    volatile unsigned char *p=mmap(NULL,4096,PROT_READ|PROT_WRITE,MAP_SHARED,fd,0);
    check(p!=MAP_FAILED,"mmap");
    p[0]=1; check(fdatasync(fd)==0,"initial sync");
    p[0]=2; usleep(25000);
    fence(fd,policy);
    struct stat a,b; check(fstat(fd,&a)==0,"stat before");
    unsigned char read;
    check(pread(fd,&read,1,0)==1,"read after stamp");
    usleep(25000); p[0]=3;
    check(fstat(fd,&b)==0,"stat after");
    printf("PROBE policy=%d mtime_before=%lld mtime_after=%lld ctime_before=%lld ctime_after=%lld same=%d\n",
      policy,ns(a.st_mtim),ns(b.st_mtim),ns(a.st_ctim),ns(b.st_ctim),same(a,b));
    check(policy ? !same(a,b) : same(a,b),"mapped writeback timestamp rule");
    int collisions=0,updates=0;
    for(int i=0;i<1000;i++) {
      fence(fd,policy); check(fstat(fd,&a)==0,"stat loop before");
      p[0]=(unsigned char)i;
      check(fstat(fd,&b)==0,"stat loop after");
      if(same(a,b)) collisions++; else updates++;
    }
    printf("TICK policy=%d repetitions=1000 collisions=%d updates=%d\n",policy,collisions,updates);
    munmap((void*)p,4096); close(fd);
  }
  if(argc>1) {
    check(mkdir("/cgroup",0700)==0,"mkdir cgroup root");
    check(mount("none","/cgroup","cgroup2",0,NULL)==0,"mount cgroup2");
    setting("/cgroup/cgroup.subtree_control","+io");
    long_write(1,argc>2 ? 1 : 2);
    long_write(0,argc>2 ? 1 : 2);
  }
  printf("KERNEL_RULE_PASS\n");
  return 0;
}
