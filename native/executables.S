.section .rodata
#ifdef PI_BUILD_ESBUILD
.globl pi_embedded_esbuild, pi_embedded_esbuild_end
.hidden pi_embedded_esbuild, pi_embedded_esbuild_end
pi_embedded_esbuild:
.incbin PI_BUILD_ESBUILD
pi_embedded_esbuild_end:
#endif
.globl pi_embedded_fd, pi_embedded_fd_end
.hidden pi_embedded_fd, pi_embedded_fd_end
pi_embedded_fd:
.incbin PI_BUILD_FD
pi_embedded_fd_end:

.globl pi_embedded_rg, pi_embedded_rg_end
.hidden pi_embedded_rg, pi_embedded_rg_end
pi_embedded_rg:
.incbin PI_BUILD_RG
pi_embedded_rg_end:

.section .note.GNU-stack,"",@progbits
