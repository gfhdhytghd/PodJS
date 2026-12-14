#pragma once
#include <cerrno>
#include <cstdint>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>
#include <zlib.h>
namespace podjs_fonts {
// PG L1 records have a big-endian header and CRC32 followed by compressed,
// little-endian ARGB words. Decode directly into the caller's owned buffer.
template <typename Word>
inline bool readGlyphRecord(const char* path, size_t expected, std::vector<Word>& raw) {
  static_assert(sizeof(Word)==1 || sizeof(Word)==4);
  raw.clear();
  if (expected<12 || expected>1024*1024 || expected%4) return false;
  const int fd=open(path,O_RDONLY|O_CLOEXEC);
  if (fd<0) return false;
  struct stat st{};
  if (fstat(fd,&st) || st.st_size<17 || st.st_size>1024*1024+4096) {
    close(fd);
    return false;
  }
  const size_t length=size_t(st.st_size);
  // Most compressed cells fit in a single read. Avoid a mapping, a page
  // fault and an unmap for every character of a newly visible string.
  uint8_t small[4096];
  const uint8_t* data=small;
  if (length<=sizeof(small)) {
    size_t at=0;
    while (at<length) {
      const ssize_t n=read(fd,small+at,length-at);
      if (n<0 && errno==EINTR) continue;
      if (n<=0) {close(fd);return false;}
      at+=size_t(n);
    }
    close(fd);
  } else {
    void* mapping=mmap(nullptr,length,PROT_READ,MAP_PRIVATE,fd,0);
    close(fd);
    if (mapping==MAP_FAILED) return false;
    data=static_cast<const uint8_t*>(mapping);
  }
  auto integer=[&](size_t offset,size_t count) {
    uint64_t n=0;
    while(count--)n=(n<<8)|data[offset++];
    return n;
  };
  bool valid=integer(0,4)==0x50474c31 && integer(4,4)==expected;
  if (valid) {
    raw.resize(expected/sizeof(Word));
    auto* bytes=reinterpret_cast<uint8_t*>(raw.data());
    uLongf size=expected;
    valid=uncompress(bytes,&size,data+16,length-16)==Z_OK && size==expected &&
          uint64_t(crc32(0,bytes,uInt(size)))==integer(8,8);
  }
  if (data!=small) munmap(const_cast<uint8_t*>(data),length);
  if (!valid) raw.clear();
  return valid;
}
}
